import { json } from "../../lib/db.ts";
import { badRequest } from "../../lib/errors.ts";
import { newId } from "../../lib/ids.ts";
import type { Actor } from "../../lib/principal.ts";
import type { Runtime } from "../jobs/runtime.ts";
import { listProviderRows, requireOrgAdmin, toProviderDto, type ProviderDto, type ProviderRow } from "./connections.ts";
import { getKind, listKinds } from "./kinds.ts";
import type { DiscoveredModel, Locality } from "./types.ts";

export interface DiscoveredServer {
  kind: string;
  kindName: string;
  baseUrl: string;
  locality: Locality;
  models: DiscoveredModel[];
  providerId: string | null;
}

export interface DiscoveryResult {
  probed: string[];
  found: DiscoveredServer[];
  saved: ProviderDto[];
}

const PROBE_TIMEOUT_MS = 1_500;

const DEFAULT_PORTS = [...new Set(listKinds().map((kind) => kind.localPort).filter((port): port is number => Boolean(port)))];

async function getJson(url: string): Promise<any | undefined> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS), headers: { accept: "application/json" } });
    if (!response.ok) return undefined;
    return await response.json();
  } catch {
    return undefined;
  }
}

/** Normaliza "host", "host:puerto" o "http://host:puerto" a orígenes http a sondear. */
export function targets(hosts: string[]): string[] {
  const out = new Set<string>();
  for (const raw of hosts) {
    const value = raw.trim();
    if (!value) continue;
    let url: URL;
    try {
      url = new URL(/^https?:\/\//i.test(value) ? value : `http://${value}`);
    } catch {
      throw badRequest("invalid_host", `«${value}» no es un host válido.`);
    }
    if (url.username || url.password) throw badRequest("invalid_host", "Los hosts no pueden llevar credenciales.");
    if (url.port) out.add(`${url.protocol}//${url.host}`);
    else for (const port of DEFAULT_PORTS) out.add(`${url.protocol}//${url.hostname}:${port}`);
  }
  return [...out];
}

function openAiModels(data: any): DiscoveredModel[] {
  return (Array.isArray(data?.data) ? data.data : []).map((row: any) => ({
    id: String(row.id),
    ...(row.max_model_len || row.context_length ? { contextWindow: Number(row.max_model_len ?? row.context_length) } : {}),
    ...(row.owned_by ? { ownedBy: String(row.owned_by) } : {})
  }));
}

export async function probe(origin: string): Promise<DiscoveredServer | null> {
  const port = Number(new URL(origin).port);
  const tags = await getJson(`${origin}/api/tags`);
  if (Array.isArray(tags?.models)) {
    return server("ollama", `${origin}/v1`, tags.models.map((row: any) => ({
      id: String(row.name ?? row.model),
      ...(row.details?.parameter_size ? { name: `${row.name} (${`${row.details.parameter_size} ${row.details.quantization_level ?? ""}`.trim()})` } : {}),
      ...(/embed/i.test(String(row.name)) ? { capabilities: { embeddings: true } } : {})
    })));
  }
  const info = await getJson(`${origin}/info`);
  if (info && typeof info.model_id === "string") {
    return server("tgi", `${origin}/v1`, [{ id: info.model_id, ...(info.max_input_tokens ? { contextWindow: Number(info.max_input_tokens) } : {}) }]);
  }
  const models = await getJson(`${origin}/v1/models`);
  if (!models || !Array.isArray(models.data)) return null;
  const list = openAiModels(models);
  const owners = new Set(list.map((model) => model.ownedBy ?? ""));
  let kind = "openai_compatible";
  if (owners.has("vllm")) kind = "vllm";
  else if (owners.has("llamacpp") || (await getJson(`${origin}/props`))?.default_generation_settings) kind = "llamacpp";
  else if (port === 1234 || owners.has("organization_owner")) kind = "lmstudio";
  else if (owners.has("localai") || (await getJson(`${origin}/readyz`)) !== undefined) kind = "localai";
  return server(kind, `${origin}/v1`, list);
}

function server(kind: string, baseUrl: string, models: DiscoveredModel[]): DiscoveredServer {
  const definition = getKind(kind)!;
  return { kind, kindName: definition.displayName, baseUrl, locality: definition.locality, models, providerId: null };
}

/** "Detectar modelos locales": sondea puertos conocidos y, si se pide, guarda las conexiones. */
export async function discoverLocal(runtime: Runtime, actor: Actor, input: { hosts?: string[]; save?: boolean }): Promise<DiscoveryResult> {
  await requireOrgAdmin(runtime.db, actor);
  const hosts = input.hosts?.length ? input.hosts : ["127.0.0.1", ...runtime.env.localLlmHosts];
  const origins = targets(hosts).slice(0, 64);
  const found = (await Promise.all(origins.map(probe))).filter((item): item is DiscoveredServer => item !== null);
  const rows = await listProviderRows(runtime.db, actor.orgId);
  const byUrl = new Map(rows.map((row) => [row.base_url?.replace(/\/+$/, ""), row]));
  const saved: ProviderDto[] = [];
  for (const item of found) {
    const existing = byUrl.get(item.baseUrl);
    item.providerId = existing?.id ?? null;
    if (!input.save) continue;
    let row: ProviderRow | undefined;
    if (existing) {
      [row] = await runtime.db.query<ProviderRow>(
        `UPDATE llm_provider SET discovered_models = $2::jsonb, last_test = $3::jsonb, updated_at = now() WHERE id = $1 RETURNING *`,
        [existing.id, json(item.models.slice(0, 500)), json({ ok: true, at: new Date().toISOString(), models: item.models.length, via: "discovery" })]
      );
    } else {
      const host = new URL(item.baseUrl).host;
      let name = `${item.kindName} (${host})`;
      if (rows.some((other) => other.name.toLowerCase() === name.toLowerCase())) name = `${name} ${newId().slice(-4)}`;
      [row] = await runtime.db.query<ProviderRow>(
        `INSERT INTO llm_provider (id, org_id, kind, name, base_url, locality, options, defaults, discovered_models, last_test, created_by_type, created_by_id)
         VALUES ($1, $2, $3, $4, $5, $6, '{}'::jsonb, $7::jsonb, $8::jsonb, $9::jsonb, $10, $11) RETURNING *`,
        [newId(), actor.orgId, item.kind, name, item.baseUrl, item.locality,
          json(item.models[0] ? { model: item.models.find((m) => !m.capabilities?.embeddings)?.id ?? item.models[0].id } : {}),
          json(item.models.slice(0, 500)), json({ ok: true, at: new Date().toISOString(), models: item.models.length, via: "discovery" }),
          actor.principal.type, actor.principal.id]
      );
      rows.push(row!);
    }
    item.providerId = row!.id;
    saved.push(toProviderDto(row!));
  }
  return { probed: origins, found, saved };
}
