import { isUuid, json, type Db, type Queryable } from "../../lib/db.ts";
import { badRequest, conflict, notFound } from "../../lib/errors.ts";
import { newId } from "../../lib/ids.ts";
import type { Actor } from "../../lib/principal.ts";
import type { RuntimeEnv } from "../jobs/env.ts";
import { requireOrgAdmin } from "./admin.ts";
import type { Runtime } from "../jobs/runtime.ts";
import { vaultOf } from "../vault/module.ts";
import { SECRET_NAME } from "../vault/service.ts";
import { defaultBaseUrl, getKind, listKinds, type ProviderKind } from "./kinds.ts";
import type { Connection, DiscoveredModel, Locality, Protocol } from "./types.ts";

export interface ProviderRow {
  id: string;
  org_id: string;
  kind: string;
  name: string;
  base_url: string | null;
  secret_name: string | null;
  locality: Locality;
  enabled: boolean;
  options: Record<string, unknown>;
  defaults: Connection["defaults"];
  discovered_models: DiscoveredModel[];
  last_test: Record<string, unknown> | null;
  created_at: Date;
  updated_at: Date;
}

/** Lo que sale por la API: nunca la credencial. */
export interface ProviderDto {
  id: string;
  kind: string;
  kindName: string;
  name: string;
  protocol: Protocol;
  baseUrl: string;
  locality: Locality;
  enabled: boolean;
  secretName: string | null;
  hasCredential: boolean;
  options: Record<string, unknown>;
  defaults: Connection["defaults"];
  discoveredModels: DiscoveredModel[];
  lastTest: Record<string, unknown> | null;
  source: "db" | "env";
  createdAt: string | null;
  updatedAt: string | null;
}

export { requireOrgAdmin };

const protocolOf = (definition: ProviderKind, options: Record<string, unknown>): Protocol => {
  const wanted = options.protocol as Protocol | undefined;
  return wanted && (wanted === definition.protocol || definition.altProtocols?.[wanted]) ? wanted : definition.protocol;
};

// --- Conexiones de entorno (arranque) -----------------------------------------

function envFor(definition: ProviderKind, env: Record<string, string>): { apiKey?: string; baseUrl?: string; model?: string; options: Record<string, unknown> } | null {
  const p = definition.envPrefix;
  if (!p) return null;
  const options: Record<string, unknown> = {};
  let apiKey = env[`${p}_API_KEY`];
  let baseUrl = env[`${p}_BASE_URL`];
  switch (definition.kind) {
    case "gemini":
      apiKey ??= env.GOOGLE_API_KEY;
      break;
    case "azure_openai":
      baseUrl ??= env.AZURE_OPENAI_ENDPOINT;
      if (env.AZURE_OPENAI_API_VERSION) options.apiVersion = env.AZURE_OPENAI_API_VERSION;
      if (!baseUrl) return null;
      break;
    case "bedrock":
      options.region = env.BEDROCK_REGION ?? env.AWS_REGION ?? "us-east-1";
      if (env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY) {
        apiKey ??= JSON.stringify({ accessKeyId: env.AWS_ACCESS_KEY_ID, secretAccessKey: env.AWS_SECRET_ACCESS_KEY, sessionToken: env.AWS_SESSION_TOKEN });
      }
      apiKey ??= env.AWS_BEARER_TOKEN_BEDROCK;
      break;
    case "vertex":
      options.project = env.VERTEX_PROJECT;
      options.location = env.VERTEX_LOCATION ?? "us-central1";
      apiKey ??= env.GOOGLE_APPLICATION_CREDENTIALS_JSON ?? env.VERTEX_ACCESS_TOKEN;
      if (!options.project) return null;
      break;
  }
  if (definition.requiresKey ? !apiKey : !baseUrl && !apiKey) return null;
  return { apiKey, baseUrl, model: env[`${p}_MODEL`], options };
}

export function envConnections(env: RuntimeEnv): Connection[] {
  const out: Connection[] = [];
  for (const definition of listKinds()) {
    const found = envFor(definition, env.providerEnv);
    if (!found) continue;
    const protocol = protocolOf(definition, found.options);
    out.push({
      id: `env:${definition.kind}`, orgId: null, kind: definition.kind, name: definition.displayName, protocol,
      baseUrl: found.baseUrl ?? defaultBaseUrl(definition, found.options, protocol), locality: definition.locality,
      apiKey: found.apiKey, options: found.options,
      defaults: { ...(found.model ?? definition.defaultModel ? { model: found.model ?? definition.defaultModel } : {}), ...(definition.defaultEmbeddingModel ? { embeddingModel: definition.defaultEmbeddingModel } : {}) },
      source: "env", enabled: true, timeoutMs: env.modelTimeoutMs
    });
  }
  return out;
}

// --- DTO ------------------------------------------------------------------------

export function toProviderDto(row: ProviderRow): ProviderDto {
  const definition = getKind(row.kind);
  const protocol = definition ? protocolOf(definition, row.options) : "openai";
  return {
    id: row.id, kind: row.kind, kindName: definition?.displayName ?? row.kind, name: row.name, protocol,
    baseUrl: row.base_url ?? (definition ? defaultBaseUrl(definition, row.options, protocol) : ""),
    locality: row.locality, enabled: row.enabled, secretName: row.secret_name, hasCredential: Boolean(row.secret_name),
    options: row.options, defaults: row.defaults, discoveredModels: row.discovered_models ?? [], lastTest: row.last_test,
    source: "db", createdAt: new Date(row.created_at).toISOString(), updatedAt: new Date(row.updated_at).toISOString()
  };
}

export function envDto(conn: Connection): ProviderDto {
  return {
    id: conn.id, kind: conn.kind, kindName: getKind(conn.kind)?.displayName ?? conn.kind, name: conn.name, protocol: conn.protocol,
    baseUrl: conn.baseUrl, locality: conn.locality, enabled: true, secretName: null, hasCredential: Boolean(conn.apiKey),
    options: { ...conn.options }, defaults: conn.defaults, discoveredModels: [], lastTest: null, source: "env", createdAt: null, updatedAt: null
  };
}

// --- Lectura --------------------------------------------------------------------

export async function listProviderRows(q: Queryable, orgId: string): Promise<ProviderRow[]> {
  return q.query<ProviderRow>("SELECT * FROM llm_provider WHERE org_id = $1 ORDER BY created_at", [orgId]);
}

export async function findProviderRow(q: Queryable, orgId: string, idOrName: string): Promise<ProviderRow | undefined> {
  const [row] = isUuid(idOrName)
    ? await q.query<ProviderRow>("SELECT * FROM llm_provider WHERE org_id = $1 AND id = $2", [orgId, idOrName])
    : await q.query<ProviderRow>("SELECT * FROM llm_provider WHERE org_id = $1 AND lower(name) = lower($2)", [orgId, idOrName]);
  return row;
}

/** Conexión utilizable: revela la credencial desde la bóveda (sólo en memoria). */
export async function connectionFromRow(runtime: Runtime, row: ProviderRow): Promise<Connection> {
  const definition = getKind(row.kind);
  if (!definition) throw badRequest("unknown_provider_kind", `No conocemos el tipo de proveedor «${row.kind}».`);
  const protocol = protocolOf(definition, row.options);
  let apiKey: string | undefined;
  if (row.secret_name) {
    try {
      apiKey = await vaultOf(runtime).reveal(runtime.db, row.org_id, row.secret_name);
    } catch {
      apiKey = undefined;
    }
  }
  return {
    id: row.id, orgId: row.org_id, kind: row.kind, name: row.name, protocol,
    baseUrl: row.base_url ?? defaultBaseUrl(definition, row.options, protocol), locality: row.locality, apiKey: apiKey?.trim(),
    options: row.options, defaults: row.defaults ?? {}, source: "db", enabled: row.enabled,
    timeoutMs: Number(row.options.timeoutMs ?? runtime.env.modelTimeoutMs)
  };
}

export const connectionReady = (conn: Connection) => conn.enabled && (!getKind(conn.kind)?.requiresKey || Boolean(conn.apiKey));

/** Todas las conexiones de la organización (base + entorno), por id. */
export async function orgConnections(runtime: Runtime, orgId: string): Promise<Connection[]> {
  const rows = await listProviderRows(runtime.db, orgId);
  const own = await Promise.all(rows.map((row) => connectionFromRow(runtime, row)));
  return [...own, ...envConnections(runtime.env)];
}

export async function getConnection(runtime: Runtime, orgId: string, idOrName: string): Promise<Connection | undefined> {
  if (idOrName.startsWith("env:")) return envConnections(runtime.env).find((conn) => conn.id === idOrName);
  const row = await findProviderRow(runtime.db, orgId, idOrName);
  return row ? connectionFromRow(runtime, row) : undefined;
}

// --- Escritura -----------------------------------------------------------------

export interface ProviderInput {
  kind?: string;
  name?: string;
  baseUrl?: string | null;
  region?: string;
  locality?: Locality;
  secretName?: string | null;
  /** Credencial nueva: se guarda cifrada en la bóveda y nunca vuelve por la API. */
  apiKey?: string;
  enabled?: boolean;
  options?: Record<string, unknown>;
  defaults?: Connection["defaults"];
}

const FORBIDDEN_OPTION = /key|secret|token|password|credential/i;

function cleanOptions(options: Record<string, unknown> | undefined): Record<string, unknown> {
  const out = { ...(options ?? {}) };
  for (const key of Object.keys(out)) {
    if (FORBIDDEN_OPTION.test(key)) throw badRequest("secret_in_options", "Las credenciales van en apiKey (bóveda), no en options.");
  }
  if (out.headers && typeof out.headers === "object") {
    for (const name of Object.keys(out.headers as object)) {
      if (/authorization|api-key|x-api-key|cookie/i.test(name)) throw badRequest("secret_in_options", "Las credenciales van en apiKey (bóveda), no en options.headers.");
    }
  }
  return out;
}

function checkBaseUrl(value: string | null | undefined) {
  if (value === undefined || value === null) return;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw badRequest("invalid_base_url", "La URL base no es válida.");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw badRequest("invalid_base_url", "La URL base tiene que ser http(s).");
  if (url.username || url.password) throw badRequest("invalid_base_url", "La URL base no puede llevar credenciales.");
}

const slug = (text: string) => text.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "proveedor";

export async function createProvider(runtime: Runtime, actor: Actor, input: ProviderInput): Promise<ProviderDto> {
  const { db } = runtime;
  await requireOrgAdmin(db, actor);
  const definition = getKind(input.kind ?? "");
  if (!definition) throw badRequest("unknown_provider_kind", `No conocemos el tipo de proveedor «${input.kind ?? ""}».`);
  const name = (input.name ?? definition.displayName).trim().slice(0, 80);
  checkBaseUrl(input.baseUrl);
  const options = cleanOptions({ ...input.options, ...(input.region ? { region: input.region } : {}) });
  if (await findProviderRow(db, actor.orgId, name)) throw conflict("provider_name_taken", "Ya hay un proveedor con ese nombre.");
  let secretName = input.secretName ?? null;
  if (secretName && !SECRET_NAME.test(secretName)) throw badRequest("invalid_secret_name", "El nombre del secreto no es válido.");
  if (input.apiKey) {
    secretName ??= `llm-${slug(name)}`;
    await vaultOf(runtime).put(db, actor, secretName, input.apiKey, `Credencial del proveedor de modelos «${name}»`);
  }
  const [row] = await db.query<ProviderRow>(
    `INSERT INTO llm_provider (id, org_id, kind, name, base_url, secret_name, locality, enabled, options, defaults, created_by_type, created_by_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::jsonb, $11, $12) RETURNING *`,
    [newId(), actor.orgId, definition.kind, name, input.baseUrl ?? null, secretName, input.locality ?? definition.locality,
      input.enabled ?? true, json(options), json(input.defaults ?? {}), actor.principal.type, actor.principal.id]
  );
  return toProviderDto(row!);
}

export async function updateProvider(runtime: Runtime, actor: Actor, id: string, input: ProviderInput): Promise<ProviderDto> {
  const { db } = runtime;
  await requireOrgAdmin(db, actor);
  const current = await findProviderRow(db, actor.orgId, id);
  if (!current) throw notFound("No encontramos ese proveedor de modelos.");
  if (input.kind && input.kind !== current.kind) throw badRequest("kind_immutable", "El tipo de proveedor no se puede cambiar; creá otro.");
  checkBaseUrl(input.baseUrl);
  const name = input.name?.trim().slice(0, 80) ?? current.name;
  if (name.toLowerCase() !== current.name.toLowerCase() && await findProviderRow(db, actor.orgId, name)) {
    throw conflict("provider_name_taken", "Ya hay un proveedor con ese nombre.");
  }
  let secretName = input.secretName === undefined ? current.secret_name : input.secretName;
  if (secretName && !SECRET_NAME.test(secretName)) throw badRequest("invalid_secret_name", "El nombre del secreto no es válido.");
  if (input.apiKey) {
    secretName ??= `llm-${slug(name)}`;
    await vaultOf(runtime).put(db, actor, secretName, input.apiKey, `Credencial del proveedor de modelos «${name}»`);
  }
  const options = input.options === undefined ? current.options : cleanOptions({ ...input.options, ...(input.region ? { region: input.region } : {}) });
  const [row] = await db.query<ProviderRow>(
    `UPDATE llm_provider SET name = $3, base_url = $4, secret_name = $5, locality = $6, enabled = $7, options = $8::jsonb,
            defaults = $9::jsonb, updated_at = now() WHERE org_id = $1 AND id = $2 RETURNING *`,
    [actor.orgId, current.id, name, input.baseUrl === undefined ? current.base_url : input.baseUrl, secretName,
      input.locality ?? current.locality, input.enabled ?? current.enabled, json(options), json(input.defaults ?? current.defaults ?? {})]
  );
  return toProviderDto(row!);
}

export async function deleteProvider(runtime: Runtime, actor: Actor, id: string): Promise<void> {
  const { db } = runtime;
  await requireOrgAdmin(db, actor);
  const current = await findProviderRow(db, actor.orgId, id);
  if (!current) throw notFound("No encontramos ese proveedor de modelos.");
  await db.query("DELETE FROM llm_provider WHERE id = $1", [current.id]);
  // La credencial creada automáticamente para este proveedor se borra con él.
  if (current.secret_name?.startsWith("llm-")) {
    const [shared] = await db.query("SELECT id FROM llm_provider WHERE org_id = $1 AND secret_name = $2 LIMIT 1", [actor.orgId, current.secret_name]);
    if (!shared) await db.query("DELETE FROM vault_secret WHERE org_id = $1 AND name = $2", [actor.orgId, current.secret_name]);
  }
}

export async function saveProbe(db: Db, orgId: string, id: string, result: Record<string, unknown>, models: DiscoveredModel[] | null) {
  await db.query(
    `UPDATE llm_provider SET last_test = $3::jsonb, discovered_models = coalesce($4::jsonb, discovered_models), updated_at = now()
      WHERE org_id = $1 AND id = $2`,
    [orgId, id, json(result), models ? json(models.slice(0, 500)) : null]
  );
}
