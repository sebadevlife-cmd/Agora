import { z } from "zod";
import type { FastifyInstance } from "fastify";
import { actorOf } from "../../lib/auth.ts";
import type { ModuleContext } from "../../lib/module.ts";
import { runtimeOf } from "../jobs/runtime.ts";
import { probeInput, runInput } from "./schema.ts";
import {
  connectionPolicies, createConnection, createRun, getRun, listConnections, probeConnection,
  roomAwsView, setConnectionEnabled, setRoomGrant, testConnection, updateConnection
} from "./service.ts";

const idParams = z.object({ id: z.uuid() });
const roomParams = z.object({ roomId: z.string().min(1) });
const runParams = z.object({ roomId: z.string().min(1), runId: z.uuid() });
const idempotencyHeader = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim().slice(0, 100) : undefined;

export async function awsRoutes(api: FastifyInstance, ctx: ModuleContext): Promise<void> {
  const runtime = runtimeOf(ctx);

  // --- Empresa: alta del conector ---------------------------------------------
  api.get("/aws/connections", async (request) => ({ connections: await listConnections(ctx.db, actorOf(request)) }));

  api.post("/aws/connections", async (request, reply) => {
    const result = await createConnection(runtime, actorOf(request), request.body);
    return reply.status(201).send(result);
  });

  api.put("/aws/connections/:id", async (request) => {
    const { id } = idParams.parse(request.params);
    return updateConnection(runtime, actorOf(request), id, request.body);
  });

  api.delete("/aws/connections/:id", async (request, reply) => {
    const { id } = idParams.parse(request.params);
    await setConnectionEnabled(runtime, actorOf(request), id, false);
    return reply.status(204).send();
  });

  api.get("/aws/connections/:id/policies", async (request) => {
    const { id } = idParams.parse(request.params);
    return { policies: await connectionPolicies(ctx.db, actorOf(request), id) };
  });

  api.post("/aws/connections/:id/test", async (request) => {
    const { id } = idParams.parse(request.params);
    return { test: await testConnection(runtime, actorOf(request), id) };
  });

  api.post("/aws/connections/:id/probe", async (request) => {
    const { id } = idParams.parse(request.params);
    const { service } = probeInput.parse(request.body);
    return { probe: await probeConnection(runtime, actorOf(request), id, service) };
  });

  // --- Sala: capacidades y corridas -------------------------------------------
  api.get("/rooms/:roomId/aws", async (request) => {
    const { roomId } = roomParams.parse(request.params);
    return roomAwsView(ctx.db, actorOf(request), roomId);
  });

  api.put("/rooms/:roomId/aws/grants", async (request) => {
    const { roomId } = roomParams.parse(request.params);
    return { view: await setRoomGrant(runtime, actorOf(request), roomId, request.body) };
  });

  api.post("/rooms/:roomId/aws/runs", async (request, reply) => {
    const { roomId } = roomParams.parse(request.params);
    const body = runInput.parse(request.body ?? {});
    const requestKey = body.requestKey ?? idempotencyHeader(request.headers["idempotency-key"]) ?? `auto-${Date.now()}`;
    const result = await createRun(runtime, actorOf(request), roomId, { connectionId: body.connectionId, requestKey });
    return reply.status(result.replayed ? 200 : 202).send(result);
  });

  api.get("/rooms/:roomId/aws/runs/:runId", async (request) => {
    const { roomId, runId } = runParams.parse(request.params);
    return getRun(ctx.db, actorOf(request), roomId, runId);
  });
}
