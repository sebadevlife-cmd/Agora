import { json, type Queryable } from "../../lib/db.ts";
import { badRequest, notFound } from "../../lib/errors.ts";
import type { Actor } from "../../lib/principal.ts";
import { BUILTIN_MODELS, guessModel, type CatalogModel } from "./catalog.ts";
import { requireOrgAdmin } from "./admin.ts";
import { getKind } from "./kinds.ts";
import type { Capabilities, Connection, DiscoveredModel } from "./types.ts";

export interface OrgModel extends CatalogModel {
  enabled: boolean;
  source: "builtin" | "override" | "custom" | "discovered";
}

interface ModelRow {
  kind: string;
  model_id: string;
  name: string | null;
  type: "chat" | "embedding" | null;
  context_window: number | null;
  max_output: number | null;
  capabilities: Partial<Capabilities>;
  input_per_mtok: string | number | null;
  output_per_mtok: string | number | null;
  enabled: boolean;
  notes: string;
}

const num = (value: string | number | null) => (value === null || value === undefined ? null : Number(value));

/** Catálogo efectivo de la organización: base + ajustes propios + modelos descubiertos en sus conexiones. */
export async function orgCatalog(q: Queryable, orgId: string, discovered: { kind: string; models: DiscoveredModel[] }[] = []): Promise<OrgModel[]> {
  const rows = await q.query<ModelRow>("SELECT * FROM llm_model WHERE org_id = $1", [orgId]);
  const byKey = new Map<string, OrgModel>();
  for (const model of BUILTIN_MODELS) byKey.set(`${model.kind}/${model.id}`, { ...model, enabled: true, source: "builtin" });
  for (const group of discovered) {
    for (const found of group.models) {
      const key = `${group.kind}/${found.id}`;
      if (byKey.has(key)) continue;
      const guess = guessModel(group.kind, found.id, found.capabilities);
      byKey.set(key, { ...guess, name: found.name ?? found.id, contextWindow: found.contextWindow ?? null, enabled: true, source: "discovered" });
    }
  }
  for (const row of rows) {
    const key = `${row.kind}/${row.model_id}`;
    const base = byKey.get(key);
    const guess = base ?? { ...guessModel(row.kind, row.model_id), enabled: true, source: "custom" as const };
    byKey.set(key, {
      ...guess,
      name: row.name ?? guess.name,
      type: row.type ?? guess.type,
      contextWindow: row.context_window ?? guess.contextWindow,
      maxOutput: row.max_output ?? guess.maxOutput,
      capabilities: { ...guess.capabilities, ...row.capabilities },
      pricing: { input: num(row.input_per_mtok) ?? guess.pricing.input, output: num(row.output_per_mtok) ?? guess.pricing.output },
      enabled: row.enabled,
      notes: row.notes || guess.notes,
      source: base && base.source !== "discovered" ? "override" : "custom"
    });
  }
  return [...byKey.values()];
}

export const discoveredOf = (conns: (Connection & { discovered?: DiscoveredModel[] })[]) =>
  conns.filter((conn) => conn.discovered?.length).map((conn) => ({ kind: conn.kind, models: conn.discovered! }));

export function findModel(catalog: OrgModel[], kind: string, id: string): OrgModel {
  return catalog.find((model) => model.kind === kind && model.id === id)
    ?? { ...guessModel(kind, id), enabled: true, source: "custom" };
}

export interface ModelInput {
  kind: string;
  id: string;
  name?: string;
  type?: "chat" | "embedding";
  contextWindow?: number | null;
  maxOutput?: number | null;
  capabilities?: Partial<Capabilities>;
  pricing?: { input?: number | null; output?: number | null };
  enabled?: boolean;
  notes?: string;
}

export async function upsertModel(q: Queryable, actor: Actor, input: ModelInput): Promise<void> {
  await requireOrgAdmin(q, actor);
  if (!getKind(input.kind)) throw badRequest("unknown_provider_kind", `No conocemos el tipo de proveedor «${input.kind}».`);
  await q.query(
    `INSERT INTO llm_model (org_id, kind, model_id, name, type, context_window, max_output, capabilities, input_per_mtok, output_per_mtok, enabled, notes, updated_by_type, updated_by_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11, $12, $13, $14)
     ON CONFLICT (org_id, kind, model_id) DO UPDATE SET
       name = EXCLUDED.name, type = EXCLUDED.type, context_window = EXCLUDED.context_window, max_output = EXCLUDED.max_output,
       capabilities = EXCLUDED.capabilities, input_per_mtok = EXCLUDED.input_per_mtok, output_per_mtok = EXCLUDED.output_per_mtok,
       enabled = EXCLUDED.enabled, notes = EXCLUDED.notes, updated_by_type = EXCLUDED.updated_by_type,
       updated_by_id = EXCLUDED.updated_by_id, updated_at = now()`,
    [actor.orgId, input.kind, input.id, input.name ?? null, input.type ?? null, input.contextWindow ?? null, input.maxOutput ?? null,
      json(input.capabilities ?? {}), input.pricing?.input ?? null, input.pricing?.output ?? null, input.enabled ?? true, input.notes ?? "",
      actor.principal.type, actor.principal.id]
  );
}

export async function deleteModelOverride(q: Queryable, actor: Actor, kind: string, id: string): Promise<void> {
  await requireOrgAdmin(q, actor);
  const rows = await q.query("DELETE FROM llm_model WHERE org_id = $1 AND kind = $2 AND model_id = $3 RETURNING model_id", [actor.orgId, kind, id]);
  if (!rows.length) throw notFound("Ese modelo no tiene ajustes propios en la organización.");
}
