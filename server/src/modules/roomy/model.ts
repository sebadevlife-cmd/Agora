import type { Runtime } from "../jobs/runtime.ts";
import { connectionInventory } from "../llm/availability.ts";
import { connectionReady, listProviderRows, orgConnections } from "../llm/connections.ts";
import { getKind } from "../llm/kinds.ts";
import { findModel, orgCatalog } from "../llm/registry.ts";
import type { DiscoveredModel } from "../llm/types.ts";

interface Candidate {
  ref: string;
  price: number | null;
  provider: string;
  model: string;
}

/**
 * Elige modelos de chat ya configurados y con herramientas, del más barato al más caro.
 * Los locales cuestan 0; si falta el precio de un modelo en la nube queda después de los conocidos.
 * No crea conexiones ni usa modelos que la organización no tenga configurados.
 */
export async function pickRoomyModelRefs(runtime: Runtime, orgId: string): Promise<string[]> {
  const rows = await listProviderRows(runtime.db, orgId);
  const discovered = rows
    .filter((row) => row.discovered_models?.length)
    .map((row) => ({ kind: row.kind, models: row.discovered_models as DiscoveredModel[] }));
  const catalog = await orgCatalog(runtime.db, orgId, discovered);
  const connections = (await orgConnections(runtime, orgId)).filter(connectionReady);
  const candidates: Candidate[] = [];

  for (const conn of connections) {
    const inventory = await connectionInventory(runtime, conn);
    const ids = inventory.models.length
      ? inventory.models.map((model) => model.id)
      : [conn.defaults.model ?? getKind(conn.kind)?.defaultModel].filter((model): model is string => Boolean(model));
    for (const id of [...new Set(ids)].slice(0, 60)) {
      const info = findModel(catalog, conn.kind, id);
      if (!info.enabled || info.type !== "chat" || info.deprecated || !info.capabilities.tools) continue;
      if (/(^|[ /._-])(embed|rerank|tts|whisper|moderation|transcribe|image-generation)([ /._-]|$)/i.test(id)) continue;
      let price: number | null = null;
      if (conn.locality !== "cloud" || (info.pricing.input === 0 && info.pricing.output === 0)) price = 0;
      else if (info.pricing.input !== null && info.pricing.output !== null) price = info.pricing.input + info.pricing.output;
      candidates.push({ ref: `${conn.id}/${id}`, price, provider: conn.name, model: id });
    }
  }

  const unique = new Map<string, Candidate>();
  for (const candidate of candidates) if (!unique.has(candidate.ref)) unique.set(candidate.ref, candidate);
  return [...unique.values()]
    .sort((a, b) => {
      const ap = a.price ?? Number.POSITIVE_INFINITY;
      const bp = b.price ?? Number.POSITIVE_INFINITY;
      return ap - bp || a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model) || a.ref.localeCompare(b.ref);
    })
    .slice(0, 4)
    .map((candidate) => candidate.ref);
}
