import { z } from "zod";
import { json, type Queryable } from "../../lib/db.ts";
import { badRequest, conflict, notFound } from "../../lib/errors.ts";
import { registerTool, type ToolContext } from "../tools/registry.ts";
import { CONNECTOR_CATALOG, type ConnectorDef, type ConnectorField, type ConnectorState } from "../vault/connectors.ts";
import { requireOrgAdmin } from "../llm/admin.ts";
import { SECRET_NAME, Vault } from "../vault/service.ts";

// Conectores para aplicaciones externas. Los que ya conocen el código (GitHub,
// n8n, ...) son catálogo; los que crea un superadmin con connector.create se
// guardan en la tabla app_connector. Cada campo es un secreto de la bóveda:
// el nombre del campo es el nombre del secreto.

interface CustomConnectorRow {
  id: string;
  org_id: string;
  name: string;
  group: string;
  summary: string | null;
  enabled: boolean;
  fields: ConnectorField[];
}

interface ConnectorView {
  id: string;
  name: string;
  group: string;
  summary: string | null;
  enabled: boolean;
  status: ConnectorState | "deshabilitado";
  fields: Array<ConnectorField & { saved: boolean }>;
}

const connectorIdPattern = /^[a-z0-9][a-z0-9_.-]{0,62}$/;

const fieldInput = z.object({
  name: z.string().trim().min(1).max(63),
  label: z.string().trim().min(1).max(120),
  hint: z.string().trim().max(500).optional(),
  multiline: z.boolean().optional()
});

const createInput = z.object({
  id: z.string().trim().min(1).max(63),
  name: z.string().trim().min(1).max(80),
  group: z.string().trim().max(60).optional(),
  summary: z.string().trim().max(300).optional(),
  fields: z.array(fieldInput).min(1).max(20),
  /** Valores opcionales: se guardan en la bóveda con el nombre del campo. */
  values: z.record(z.string(), z.string()).optional()
});

const testInput = z.object({
  connectorId: z.string().trim().min(1).max(63)
});

const disableInput = z.object({
  connectorId: z.string().trim().min(1).max(63),
  enabled: z.boolean()
});

const statusOf = (fields: Array<ConnectorField & { saved: boolean }>, enabled: boolean): ConnectorView["status"] =>
  !enabled ? "deshabilitado" : fields.every((field) => field.saved) ? "conectado" : "sin-conectar";

const viewOf = (id: string, name: string, group: string, summary: string | null, enabled: boolean, fields: Array<ConnectorField & { saved: boolean }>): ConnectorView => ({
  id,
  name,
  group,
  summary,
  enabled,
  status: statusOf(fields, enabled),
  fields
});

const storedSecretNames = async (q: Queryable, orgId: string): Promise<Set<string>> => {
  const rows = await q.query<{ name: string }>(
    "SELECT name FROM vault_secret WHERE org_id = $1", [orgId]);
  return new Set(rows.map((row) => row.name));
};

const listConnectors = async (q: Queryable, orgId: string): Promise<ConnectorView[]> => {
  const rows = await q.query<CustomConnectorRow>(
    "SELECT * FROM app_connector WHERE org_id = $1 ORDER BY name", [orgId]);
  const stored = await storedSecretNames(q, orgId);
  const views: ConnectorView[] = [];
  for (const def of CONNECTOR_CATALOG) {
    const fields = def.fields.map((field) => ({ ...field, saved: stored.has(field.name) }));
    views.push(viewOf(def.id, def.name, def.group, def.summary, true, fields));
  }
  for (const row of rows) {
    const fields = row.fields.map((field) => ({ ...field, saved: stored.has(field.name) }));
    views.push(viewOf(row.id, row.name, row.group, row.summary, row.enabled, fields));
  }
  return views;
};

const findConnector = async (q: Queryable, orgId: string, id: string): Promise<ConnectorView | undefined> => {
  const stored = await storedSecretNames(q, orgId);
  const needle = id.toLowerCase();
  const def = CONNECTOR_CATALOG.find((item) => item.id === needle || item.id.toLowerCase() === needle);
  if (def) {
    const fields = def.fields.map((field) => ({ ...field, saved: stored.has(field.name) }));
    return viewOf(def.id, def.name, def.group, def.summary, true, fields);
  }
  const [row] = await q.query<CustomConnectorRow>(
    "SELECT * FROM app_connector WHERE org_id = $1 AND id = $2", [orgId, id]);
  if (!row) return undefined;
  const fields = row.fields.map((field) => ({ ...field, saved: stored.has(field.name) }));
  return viewOf(row.id, row.name, row.group, row.summary, row.enabled, fields);
};

const requireSuperAdmin = async (ctx: ToolContext) => {
  await requireOrgAdmin(ctx.db, ctx.actor);
};

registerTool({
  id: "connector.list",
  name: "Listar conectores",
  description: "Lista los conectores conocidos (GitHub, n8n, ...) y los creados con connector.create, con el estado de cada campo (conectado, sin-conectar, deshabilitado).",
  category: "connector",
  risk: "read",
  input: z.object({}).strict(),
  async handler(_input, ctx) {
    const connectors = await listConnectors(ctx.db, ctx.actor.orgId);
    return { data: { connectors }, summary: `Hay ${connectors.length} conector(es).` };
  }
});

registerTool({
  id: "connector.create",
  name: "Crear un conector",
  description: "Crea un conector para una aplicación externa. Define el id, el nombre y los campos; cada campo es un secreto de la bóveda (el nombre del campo es el nombre del secreto). Los valores opcionales se guardan en la bóveda y nunca se devuelven. Requiere aprobación.",
  category: "connector",
  risk: "write",
  defaultRequiresApproval: true,
  input: createInput,
  async handler(input, ctx) {
    await requireSuperAdmin(ctx);
    const id = input.id.toLowerCase();
    if (!connectorIdPattern.test(id)) throw badRequest("invalid_connector_id", "El id del conector debe ser minúsculas, con números, puntos, guiones o guiones bajos.");
    if (CONNECTOR_CATALOG.some((item) => item.id === id)) throw conflict("connector_taken", "Ya existe un conector con ese id.");
    const [taken] = await ctx.db.query<{ id: string }>(
      "SELECT id FROM app_connector WHERE org_id = $1 AND id = $2 LIMIT 1", [ctx.actor.orgId, id]);
    if (taken) throw conflict("connector_taken", "Ya existe un conector con ese id.");
    const names = new Set<string>();
    for (const field of input.fields) {
      if (!SECRET_NAME.test(field.name)) throw badRequest("invalid_secret_name", `El nombre del campo «${field.name}» no es válido.`);
      if (names.has(field.name)) throw badRequest("duplicate_secret_name", `El conector repite el campo «${field.name}».`);
      names.add(field.name);
    }
    if (input.values) {
      for (const name of Object.keys(input.values)) {
        if (!names.has(name)) throw badRequest("unknown_field_value", `El conector no tiene el campo «${name}».`);
      }
    }
    await ctx.db.query(
      `INSERT INTO app_connector (id, org_id, name, "group", summary, enabled, fields)
       VALUES ($1, $2, $3, $4, $5, true, $6::jsonb)`,
      [id, ctx.actor.orgId, input.name.trim(), input.group?.trim() || "General", input.summary?.trim() || null, json(input.fields)]
    );
    // Los valores opcionales se guardan en la bóveda; el valor nunca sale por el tool.
    if (input.values) {
      const vault = new Vault(ctx.env);
      for (const [name, value] of Object.entries(input.values)) {
        await vault.put(ctx.db, ctx.actor, name, value, `Credencial del conector «${input.name.trim()}»`);
      }
    }
    return { data: { connector: { id, name: input.name.trim(), group: input.group?.trim() || "General", enabled: true } },
      summary: `Creé el conector «${input.name.trim()}».` };
  }
});

registerTool({
  id: "connector.test",
  name: "Probar un conector",
  description: "Verifica el conector: existe, está habilitado y sus campos (secretos) están cargados en la bóveda. Devuelve ok o el error concreto.",
  category: "connector",
  risk: "external",
  defaultEnabled: false,
  defaultRequiresApproval: true,
  input: testInput,
  async handler(input, ctx) {
    await requireSuperAdmin(ctx);
    const connector = await findConnector(ctx.db, ctx.actor.orgId, input.connectorId);
    if (!connector) throw notFound("No encontramos ese conector.");
    if (!connector.enabled) throw badRequest("connector_disabled", "El conector está deshabilitado.");
    const missing = connector.fields.filter((field) => !field.saved).map((field) => field.name);
    if (missing.length) throw badRequest("missing_secrets", `Faltan ${missing.length} campo(s) cargado(s): ${missing.join(", ")}.`);
    return { data: { connectorId: connector.id, ok: true, checked: connector.fields.length },
      summary: `El conector «${connector.name}» está conectado (${connector.fields.length} campo(s) cargado(s)).` };
  }
});

registerTool({
  id: "connector.disable",
  name: "Deshabilitar o habilitar un conector",
  description: "Activa o desactiva un conector (sólo los creados con connector.create; no borra la credencial). Requiere aprobación.",
  category: "connector",
  risk: "write",
  defaultRequiresApproval: true,
  input: disableInput,
  async handler(input, ctx) {
    await requireSuperAdmin(ctx);
    const [row] = await ctx.db.query<CustomConnectorRow>(
      "SELECT * FROM app_connector WHERE org_id = $1 AND id = $2", [ctx.actor.orgId, input.connectorId]);
    if (!row) throw notFound("No encontramos ese conector.");
    await ctx.db.query("UPDATE app_connector SET enabled = $2 WHERE org_id = $3 AND id = $4",
      [input.enabled, ctx.actor.orgId, input.connectorId]);
    return { data: { connectorId: row.id, enabled: input.enabled }, summary: input.enabled ? `Hacé el conector «${row.name}».` : `Deshabilité el conector «${row.name}».` };
  }
});
