import { z } from "zod";
import { actorOf } from "../../lib/auth.ts";
import { notFound } from "../../lib/errors.ts";
import { defineModule } from "../../lib/module.ts";
import { runtimeOf } from "../jobs/runtime.ts";
import { requireOrgAdmin } from "./admin.ts";
import { connectionInventory } from "./availability.ts";
import {
  connectionFromRow, connectionReady, createProvider, deleteProvider, envConnections, envDto, findProviderRow, listProviderRows,
  orgConnections, saveProbe, toProviderDto, updateProvider
} from "./connections.ts";
import { discoverLocal } from "./discovery.ts";
import { pingModel, testConnection } from "./gateway.ts";
import { listKinds } from "./kinds.ts";
import { deleteModelOverride, orgCatalog, upsertModel } from "./registry.ts";
import { loadRouting, saveRouting, TASK_TYPES } from "./routing.ts";
import { budgetInput, createBudget, deleteBudget, listBudgets, queryUsage, updateBudget, usageQuery } from "./usage.ts";
import "./tools.ts";
import type { DiscoveredModel } from "./types.ts";

const idParams = z.object({ id: z.string().min(1).max(120) });
const locality = z.enum(["cloud", "local", "self_hosted"]);
const defaults = z.object({
  model: z.string().max(200).optional(),
  temperature: z.number().min(0).max(2).optional(),
  maxTokens: z.number().int().positive().max(1_000_000).optional(),
  embeddingModel: z.string().max(200).optional()
}).strict();
const providerBody = z.object({
  kind: z.string().min(2).max(40),
  name: z.string().trim().min(1).max(80).optional(),
  baseUrl: z.string().url().max(500).nullable().optional(),
  region: z.string().max(40).optional(),
  locality: locality.optional(),
  secretName: z.string().max(63).nullable().optional(),
  apiKey: z.string().min(1).max(16_384).optional(),
  enabled: z.boolean().optional(),
  options: z.record(z.string(), z.unknown()).optional(),
  defaults: defaults.optional()
}).strict();
const providerPatch = providerBody.partial();
const discoverBody = z.object({ hosts: z.array(z.string().max(200)).max(32).optional(), save: z.boolean().optional() }).optional();
const capabilities = z.object({
  tools: z.boolean(), vision: z.boolean(), json: z.boolean(), embeddings: z.boolean(), streaming: z.boolean(), reasoning: z.boolean()
}).partial();
const modelBody = z.object({
  kind: z.string().min(2).max(40),
  id: z.string().min(1).max(200),
  name: z.string().max(120).optional(),
  type: z.enum(["chat", "embedding"]).optional(),
  contextWindow: z.number().int().positive().nullable().optional(),
  maxOutput: z.number().int().positive().nullable().optional(),
  capabilities: capabilities.optional(),
  pricing: z.object({ input: z.number().nonnegative().nullable().optional(), output: z.number().nonnegative().nullable().optional() }).optional(),
  enabled: z.boolean().optional(),
  notes: z.string().max(500).optional()
}).strict();
const modelKey = z.object({ kind: z.string().min(2).max(40), id: z.string().min(1).max(200) });
const budgetPatch = z.object({
  softLimitUsd: z.number().nonnegative().nullable().optional(),
  hardLimitUsd: z.number().nonnegative().nullable().optional(),
  hardAction: z.enum(["fallback_local", "block"]).optional(),
  enabled: z.boolean().optional()
}).strict();
const modelsQuery = z.object({ kind: z.string().max(40).optional(), type: z.enum(["chat", "embedding"]).optional(), available: z.enum(["true", "false"]).optional() });

export default defineModule({
  name: "llm",
  order: 115,
  routes(api, ctx) {
    const runtime = runtimeOf(ctx);
    const { db } = ctx;

    // --- Proveedores ---------------------------------------------------------
    api.get("/model-providers/kinds", async (request) => {
      actorOf(request);
      return {
        kinds: listKinds().map((kind) => ({
          kind: kind.kind, displayName: kind.displayName, protocol: kind.protocol, altProtocols: Object.keys(kind.altProtocols ?? {}),
          locality: kind.locality, defaultBaseUrl: kind.defaultBaseUrl, regions: kind.regions ?? null, requiresKey: kind.requiresKey,
          envPrefix: kind.envPrefix ?? null, defaultModel: kind.defaultModel ?? null, docsUrl: kind.docsUrl ?? null,
          notes: kind.notes ?? null, verified: kind.verified
        })),
        taskTypes: TASK_TYPES
      };
    });

    api.get("/model-providers", async (request) => {
      const actor = actorOf(request);
      const rows = await listProviderRows(db, actor.orgId);
      return { providers: [...rows.map(toProviderDto), ...envConnections(runtime.env).map(envDto)] };
    });

    api.get("/model-providers/available", async (request) => {
      const actor = actorOf(request);
      await requireOrgAdmin(db, actor);
      const { refresh } = z.object({ refresh: z.enum(["true", "false"]).optional() }).parse(request.query);
      const connections = await orgConnections(runtime, actor.orgId);
      const inventory = await Promise.all(connections.map(async conn => ({
        id: conn.id, ...await connectionInventory(runtime, conn, refresh === "true")
      })));
      return { inventory };
    });

    api.post("/model-providers", async (request, reply) => {
      const provider = await createProvider(runtime, actorOf(request), providerBody.parse(request.body ?? {}));
      return reply.status(201).send({ provider });
    });

    api.post("/model-providers/discover-local", async (request) => {
      return discoverLocal(runtime, actorOf(request), discoverBody.parse(request.body ?? undefined) ?? {});
    });

    api.get("/model-providers/:id", async (request) => {
      const actor = actorOf(request);
      const { id } = idParams.parse(request.params);
      if (id.startsWith("env:")) {
        const conn = envConnections(runtime.env).find((item) => item.id === id);
        if (!conn) throw notFound("No encontramos ese proveedor de modelos.");
        return { provider: envDto(conn) };
      }
      const row = await findProviderRow(db, actor.orgId, id);
      if (!row) throw notFound("No encontramos ese proveedor de modelos.");
      return { provider: toProviderDto(row) };
    });

    api.put("/model-providers/:id", async (request) => {
      const { id } = idParams.parse(request.params);
      return { provider: await updateProvider(runtime, actorOf(request), id, providerPatch.parse(request.body ?? {})) };
    });

    api.delete("/model-providers/:id", async (request, reply) => {
      const { id } = idParams.parse(request.params);
      await deleteProvider(runtime, actorOf(request), id);
      return reply.status(204).send();
    });

    api.post("/model-providers/:id/test", async (request) => {
      const actor = actorOf(request);
      await requireOrgAdmin(db, actor);
      const { id } = idParams.parse(request.params);
      const probe = z.object({ model: z.string().trim().min(1).max(200).optional() }).parse(request.body ?? {});
      if (id.startsWith("env:")) {
        const conn = envConnections(runtime.env).find((item) => item.id === id);
        if (!conn) throw notFound("No encontramos ese proveedor de modelos.");
        return { result: probe.model ? await pingModel(conn, probe.model) : await testConnection(conn) };
      }
      const row = await findProviderRow(db, actor.orgId, id);
      if (!row) throw notFound("No encontramos ese proveedor de modelos.");
      const conn = await connectionFromRow(runtime, row);
      if (probe.model) {
        if (!connectionReady({ ...conn, enabled: true })) {
          return { result: { ok: false, latencyMs: 0, models: null, error: { kind: "auth", message: "Falta la credencial del proveedor." } } };
        }
        return { result: await pingModel(conn, probe.model) };
      }
      const result = connectionReady({ ...conn, enabled: true })
        ? await testConnection(conn)
        : { ok: false, latencyMs: 0, models: null, error: { kind: "auth", message: "Falta la credencial del proveedor." } };
      await saveProbe(db, actor.orgId, row.id, { ok: result.ok, at: new Date().toISOString(), latencyMs: result.latencyMs,
        models: result.models?.length ?? null, ...(result.error ? { error: result.error } : {}) }, result.models);
      return { result };
    });

    // --- Catálogo ------------------------------------------------------------
    api.get("/models", async (request) => {
      const actor = actorOf(request);
      const query = modelsQuery.parse(request.query);
      const rows = await listProviderRows(db, actor.orgId);
      const discovered = rows.filter((row) => row.discovered_models?.length).map((row) => ({ kind: row.kind, models: row.discovered_models as DiscoveredModel[] }));
      const conns = [...await Promise.all(rows.map((row) => connectionFromRow(runtime, row))), ...envConnections(runtime.env)];
      const ready = (kind: string) => conns.filter((conn) => conn.kind === kind && connectionReady(conn)).map((conn) => ({ id: conn.id, name: conn.name }));
      const models = (await orgCatalog(db, actor.orgId, discovered))
        .filter((model) => (!query.kind || model.kind === query.kind) && (!query.type || model.type === query.type))
        .map((model) => {
          const providers = ready(model.kind);
          return { ...model, ref: providers[0] ? `${providers[0].name}/${model.id}` : `${model.kind}:${model.id}`, available: providers.length > 0, providers };
        })
        .filter((model) => !query.available || String(model.available) === query.available);
      return { models };
    });

    api.put("/models", async (request) => {
      const body = modelBody.parse(request.body ?? {});
      await upsertModel(db, actorOf(request), body);
      return { ok: true };
    });

    api.delete("/models", async (request, reply) => {
      const { kind, id } = modelKey.parse(request.query);
      await deleteModelOverride(db, actorOf(request), kind, id);
      return reply.status(204).send();
    });

    // --- Ruteo ---------------------------------------------------------------
    api.get("/model-routing", async (request) => {
      const actor = actorOf(request);
      return { ...await loadRouting(db, actor.orgId), serverDefault: runtime.env.defaultModel };
    });

    api.put("/model-routing", async (request) => {
      const body = (request.body ?? {}) as Record<string, unknown>;
      const wrapped = "routing" in body;
      const version = wrapped && typeof body.version === "number" ? body.version : undefined;
      return saveRouting(db, actorOf(request), wrapped ? body.routing : body, version);
    });

    // --- Uso y presupuestos --------------------------------------------------
    api.get("/usage", async (request) => queryUsage(db, actorOf(request), usageQuery.parse(request.query)));

    api.get("/model-budgets", async (request) => ({ budgets: await listBudgets(db, actorOf(request)) }));

    api.post("/model-budgets", async (request, reply) => {
      const budget = await createBudget(db, actorOf(request), budgetInput.parse(request.body ?? {}));
      return reply.status(201).send({ budget });
    });

    api.put("/model-budgets/:id", async (request) => {
      const { id } = z.object({ id: z.uuid() }).parse(request.params);
      return { budget: await updateBudget(db, actorOf(request), id, budgetPatch.parse(request.body ?? {})) };
    });

    api.delete("/model-budgets/:id", async (request, reply) => {
      const { id } = z.object({ id: z.uuid() }).parse(request.params);
      await deleteBudget(db, actorOf(request), id);
      return reply.status(204).send();
    });
  }
});
