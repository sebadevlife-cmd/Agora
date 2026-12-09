import { createHash } from "node:crypto";
import type { Runtime } from "../jobs/runtime.ts";
import { adapterFor } from "./adapters/index.ts";
import { connectionReady } from "./connections.ts";
import { LlmError } from "./errors.ts";
import { getKind } from "./kinds.ts";
import type { Connection, DiscoveredModel } from "./types.ts";

interface Inventory {
  models: DiscoveredModel[];
  status: "detected" | "configured" | "unavailable";
}

interface CacheEntry {
  fingerprint: string;
  expires: number;
  result: Promise<Inventory>;
}

const cache = new WeakMap<Runtime, Map<string, CacheEntry>>();

async function list(conn: Connection): Promise<Inventory> {
  const definition = getKind(conn.kind);
  const model = conn.defaults.model ?? definition?.defaultModel;
  const configured: Inventory = { models: model ? [{ id: model }] : [], status: "configured" };
  const adapter = adapterFor(conn.protocol);
  if (!adapter.listModels || definition?.openai?.modelsPath === null || conn.protocol === "vertex") return configured;

  try {
    const models = await adapter.listModels({ ...conn, timeoutMs: Math.min(conn.timeoutMs, 4_000) });
    return { models: models.filter(({ id }) => id && id !== "undefined" && id !== "null"), status: "detected" };
  } catch (error) {
    // Algunas claves permiten generar pero no consultar el catálogo.
    if (error instanceof LlmError && [403, 404, 405, 501].includes(error.options.providerStatus ?? 0)) return configured;
    return { models: [], status: "unavailable" };
  }
}

/** Inventario por conexión y credencial. Sólo consulta el listado; nunca envía contexto de sala. */
export function connectionInventory(runtime: Runtime, conn: Connection, refresh = false): Promise<Inventory> {
  if (!connectionReady(conn)) return Promise.resolve({ models: [], status: "unavailable" });
  let entries = cache.get(runtime);
  if (!entries) {
    entries = new Map();
    cache.set(runtime, entries);
  }
  const now = Date.now();
  const fingerprint = createHash("sha256").update(JSON.stringify([
    conn.kind, conn.protocol, conn.baseUrl, conn.apiKey, conn.options, conn.defaults.model
  ])).digest("hex");
  const stored = entries.get(conn.id);
  if (stored?.fingerprint === fingerprint && stored.expires > now && (!refresh || stored.expires === Infinity)) return stored.result;
  for (const [id, entry] of entries) if (entry.expires <= now) entries.delete(id);
  const entry: CacheEntry = {
    fingerprint,
    expires: Infinity,
    result: list(conn).then(result => {
      entry.expires = Date.now() + (result.status === "unavailable" ? 30_000 : 300_000);
      return result;
    })
  };
  entries.set(conn.id, entry);
  return entry.result;
}
