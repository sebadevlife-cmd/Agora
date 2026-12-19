import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { actorOf } from "../../lib/auth.ts";
import { defineModule } from "../../lib/module.ts";
import { runtimeOf } from "../jobs/runtime.ts";
import "./engine.ts";
import * as service from "./service.ts";
import { registerStarRoutes } from "./star-flows.ts";
import "./templates.ts";

const workflowKey = z.string().regex(/^[a-z0-9][a-z0-9_.-]{1,62}$/);
const roomParams = z.object({ roomId: z.string() });
const workflowParams = roomParams.extend({ workflowId: workflowKey });
const runParams = roomParams.extend({ runId: z.string(), workflowId: workflowKey.optional() });
const stepParams = runParams.extend({ stepId: z.string().max(63), decision: z.enum(["approve", "reject"]) });
const orgParams = z.object({ workflowId: workflowKey });
const runBody = z.object({
  inputs: z.record(z.string(), z.unknown()).optional(),
  idempotencyKey: z.string().min(1).max(200).optional()
});
const decisionBody = z.object({ comment: z.string().max(1000).optional(), reason: z.string().max(1000).optional() }).optional();
const runsQuery = z.object({ limit: z.coerce.number().int().min(1).max(100).optional() });

/** Acepta { definition: {...} } o la definición directamente. */
const definitionOf = (body: unknown) => {
  const value = (body ?? {}) as Record<string, unknown>;
  return value.definition && typeof value.definition === "object" ? value.definition : value;
};

const idempotencyHeader = (request: FastifyRequest) => {
  const header = request.headers["idempotency-key"];
  return typeof header === "string" && header.length <= 200 ? header : undefined;
};

export default defineModule({
  name: "workflows",
  order: 130,
  routes(api, ctx) {
    const runtime = runtimeOf(ctx);
    const { db } = ctx;
    registerStarRoutes(api, runtime);
    api.get("/workflow-decisions", async request => ({
      decisions: await service.pendingDecisions(db, actorOf(request))
    }));
    runtime.onStart(async (rt) => {
      const resumed = await service.resumeActiveRuns(rt);
      if (resumed) rt.log.info({ resumed }, "Ejecuciones de flujos reanudadas");
    });

    api.get("/rooms/:roomId/workflows", async (request) => {
      const { roomId } = roomParams.parse(request.params);
      return { workflows: await service.listWorkflows(db, actorOf(request), roomId) };
    });

    api.get("/rooms/:roomId/workflows/:workflowId", async (request) => {
      const { roomId, workflowId } = workflowParams.parse(request.params);
      return { workflow: await service.getWorkflow(db, actorOf(request), roomId, workflowId) };
    });

    api.put("/rooms/:roomId/workflows/:workflowId", async (request) => {
      const { roomId, workflowId } = workflowParams.parse(request.params);
      return { workflow: await service.putRoomWorkflow(db, actorOf(request), roomId, workflowId, definitionOf(request.body)) };
    });

    api.delete("/rooms/:roomId/workflows/:workflowId", async (request) => {
      const { roomId, workflowId } = workflowParams.parse(request.params);
      return { workflow: await service.resetRoomWorkflow(db, actorOf(request), roomId, workflowId) };
    });

    api.get("/rooms/:roomId/workflows/:workflowId/runs", async (request) => {
      const { roomId, workflowId } = workflowParams.parse(request.params);
      const { limit } = runsQuery.parse(request.query);
      return { runs: await service.listRuns(db, actorOf(request), roomId, { key: workflowId, limit }) };
    });

    api.post("/rooms/:roomId/workflows/:workflowId/runs", async (request, reply) => {
      const { roomId, workflowId } = workflowParams.parse(request.params);
      const body = runBody.parse(request.body ?? {});
      const result = await service.startRun(runtime, actorOf(request), roomId, workflowId, {
        inputs: body.inputs, idempotencyKey: idempotencyHeader(request) ?? body.idempotencyKey
      });
      return reply.status(result.created ? 201 : 200).send({ run: result.run });
    });

    // Rutas de ejecución: bajo el flujo o, más corto, bajo la sala.
    for (const prefix of ["/rooms/:roomId/workflows/:workflowId/runs", "/rooms/:roomId/runs"]) {
      api.get(`${prefix}/:runId`, async (request) => {
        const { roomId, runId, workflowId } = runParams.parse(request.params);
        return { run: await service.getRun(db, actorOf(request), roomId, runId, workflowId) };
      });

      api.post(`${prefix}/:runId/steps/:stepId/:decision`, async (request) => {
        const { roomId, runId, stepId, decision, workflowId } = stepParams.parse(request.params);
        const body = decisionBody.parse(request.body ?? undefined);
        const run = await service.decideStep(runtime, actorOf(request), roomId, {
          runId, stepId, decision: decision === "approve" ? "approved" : "rejected",
          comment: body?.comment ?? body?.reason, key: workflowId
        });
        return { run };
      });

      api.post(`${prefix}/:runId/cancel`, async (request) => {
        const { roomId, runId, workflowId } = runParams.parse(request.params);
        return { run: await service.cancelRun(runtime, actorOf(request), roomId, runId, workflowId) };
      });
    }

    api.get("/rooms/:roomId/runs", async (request) => {
      const { roomId } = roomParams.parse(request.params);
      const { limit } = runsQuery.parse(request.query);
      return { runs: await service.listRuns(db, actorOf(request), roomId, { limit }) };
    });

    api.get("/workflows", async (request) => ({ workflows: await service.listOrgWorkflows(db, actorOf(request)) }));

    api.get("/workflows/:workflowId", async (request) => {
      const { workflowId } = orgParams.parse(request.params);
      return { workflow: await service.getOrgWorkflow(db, actorOf(request), workflowId) };
    });

    api.put("/workflows/:workflowId", async (request) => {
      const { workflowId } = orgParams.parse(request.params);
      return { workflow: await service.putOrgWorkflow(db, actorOf(request), workflowId, definitionOf(request.body)) };
    });
  },
  roomSnapshot: (q, { room }) => service.workflowRunsSnapshot(q, room.id)
});
