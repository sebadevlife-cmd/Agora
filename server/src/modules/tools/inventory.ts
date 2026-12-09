import { z } from "zod";
import { CONNECTOR_CATALOG } from "../vault/connectors.ts";
import { registerTool } from "./registry.ts";

export const INVENTORY_TOOL = "agora.listar_integraciones";

registerTool({
  id: INVENTORY_TOOL,
  name: "Listar integraciones",
  description: "Consulta la configuración y las últimas comprobaciones registradas para esta organización.",
  category: "integraciones",
  risk: "read",
  input: z.object({}).strict(),
  async handler(_input, { db, actor }) {
    const org = [actor.orgId];
    const fields = CONNECTOR_CATALOG.flatMap(item => item.fields.map(field => field.name));
    const saved = new Set((await db.query<{ name: string }>(
      "SELECT name FROM vault_secret WHERE org_id = $1 AND name = ANY($2::text[])",
      [actor.orgId, fields]
    )).map(row => row.name));
    const entries = CONNECTOR_CATALOG.map(item => {
      const configured = item.fields.filter(field => saved.has(field.name));
      return {
        servicio: item.name, estado: configured.length ? "configurada sin verificar" : "sin configurar",
        alcance: configured.map(field => field.label).join(", "), verificado: null as string | null
      };
    });
    const google = await db.query<{ status: string }>("SELECT DISTINCT status FROM google_connection WHERE org_id = $1", org);
    entries.push({ servicio: "Google Workspace", estado: google.some(row => row.status === "active")
      ? "configurada sin verificar" : google.length ? "requiere atención" : "sin configurar",
      alcance: "Conexiones de la organización", verificado: null });
    const [ghl] = await db.query<{ ok: boolean; checked_at: Date }>(
      "SELECT issue IS NULL AS ok, checked_at FROM ghl_connection WHERE org_id = $1", org);
    entries.push({ servicio: "GoHighLevel", estado: ghl ? ghl.ok ? "disponible" : "requiere atención" : "sin configurar",
      alcance: "Consulta de contactos", verificado: ghl ? new Date(ghl.checked_at).toISOString() : null });
    const models = await db.query<{ name: string; enabled: boolean; ok: string | null; at: string | null }>(
      "SELECT name, enabled, last_test->>'ok' AS ok, last_test->>'at' AS at FROM llm_provider WHERE org_id = $1 ORDER BY name", org);
    for (const model of models) {
      entries.push({ servicio: model.name, estado: !model.enabled ? "deshabilitada" : model.ok === "true"
        ? "disponible" : model.ok === "false" ? "requiere atención" : "configurada sin verificar",
        alcance: "Prueba de conexión del proveedor de modelos", verificado: model.at });
    }
    return { data: { integraciones: entries }, summary: `Consulté ${entries.length} integraciones de la organización.` };
  }
});
