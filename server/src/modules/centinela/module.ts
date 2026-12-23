import { z } from "zod";
import { actorOf } from "../../lib/auth.ts";
import { defineModule } from "../../lib/module.ts";
import { runtimeOf } from "../jobs/runtime.ts";
import { registerPulse } from "../schedules/module.ts";
import {
  centinelaPulse, getConfig, getInventory, listAvisosCentinela, listAuditoria, listPedidos, listRuns, putConfig, resolveRequest, runPass
} from "./service.ts";

const runBody = z.object({ mode: z.enum(["simulacion", "real"]).optional(), trigger: z.string().max(40).optional() });
const configBody = z.object({
  mode: z.enum(["simulacion", "real"]).optional(),
  intervalHours: z.number().int().min(1).max(24).optional(),
  maxActions: z.number().int().min(1).max(200).optional(),
  maxWakes: z.number().int().min(0).max(100).optional(),
  dailyCostLimitUsd: z.number().min(0).max(1000).optional()
});
const limitQuery = z.object({ limit: z.coerce.number().int().min(1).max(500).optional() });
const requestParams = z.object({ requestId: z.string() });
const requestBody = z.object({ decision: z.boolean().default(true) });

registerPulse(async (runtime) => {
  await centinelaPulse(runtime);
});

/**
 * Centinela de bloqueos. Revisa los avisos abiertos con acceso de solo lectura al
 * inventario (herramientas, credenciales, conectores, salas, agentes, tareas) y aplica
 * sólo acciones seguras y auditadas. Todo arranca en modo simulación.
 */
export default defineModule({
  name: "centinela",
  order: 160,
  routes(api, ctx) {
    const runtime = runtimeOf(ctx);
    const { db } = ctx;

    api.get("/centinela/config", async (request) => ({ config: await getConfig(db, actorOf(request).orgId) }));

    api.put("/centinela/config", async (request) => ({
      config: await putConfig(db, actorOf(request), configBody.parse(request.body ?? {}))
    }));

    api.get("/centinela/inventario", async (request) => {
      const inv = await getInventory(db, actorOf(request));
      // Se devuelve sin índices internos ni valores de la bóveda.
      const { toolById: _t, roomById: _r, taskById: _k, projectById: _p, secretByName: _s, connectorById: _c, ...rest } = inv;
      return { inventory: rest };
    });

    api.get("/centinela/avisos", async (request) => ({ alerts: await listAvisosCentinela(db, actorOf(request)) }));

    api.get("/centinela/auditoria", async (request) => {
      const { limit } = limitQuery.parse(request.query ?? {});
      return { actions: await listAuditoria(db, actorOf(request), limit ?? 100), runs: await listRuns(db, actorOf(request), 20) };
    });

    api.post("/centinela/run", async (request) => {
      const body = runBody.parse(request.body ?? {});
      return { report: await runPass(runtime, actorOf(request), { mode: body.mode, trigger: body.trigger ?? "manual" }) };
    });

    api.get("/centinela/pedidos", async (request) => ({ requests: await listPedidos(db, actorOf(request)) }));

    api.post("/centinela/pedidos/:requestId/responder", async (request) => {
      const { requestId } = requestParams.parse(request.params);
      const { decision } = requestBody.parse(request.body ?? {});
      return resolveRequest(db, actorOf(request), requestId, decision);
    });
  }
});
