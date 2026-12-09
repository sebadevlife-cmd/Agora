import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { actorOf } from "../../lib/auth.ts";
import type { ModuleContext } from "../../lib/module.ts";
import * as service from "./service.ts";

const roomParams = z.object({ roomId: z.string() });
const artifactParams = roomParams.extend({ artifactId: z.string() });
const revisionParams = artifactParams.extend({ revisionId: z.string() });

const createBody = z.object({
  type: z.string().trim().min(1).max(40),
  title: z.string().trim().min(1).max(140),
  content: z.unknown(),
  note: z.string().trim().max(500).optional()
});

const revisionBody = z.object({
  baseRevisionId: z.string().uuid().nullable(),
  content: z.unknown(),
  note: z.string().trim().max(500).optional(),
  title: z.string().trim().min(1).max(140).optional()
});

const restoreBody = z
  .object({
    baseRevisionId: z.string().uuid().nullable().optional(),
    note: z.string().trim().max(500).optional()
  })
  .default({});

const revisionsQuery = z.object({
  before: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(200).optional()
});

export async function artifactRoutes(api: FastifyInstance, { db }: ModuleContext) {
  api.get("/rooms/:roomId/artifacts", async (request) => {
    const { roomId } = roomParams.parse(request.params);
    return { artifacts: await service.listArtifacts(db, actorOf(request), roomId) };
  });

  api.post("/rooms/:roomId/artifacts", async (request, reply) => {
    const { roomId } = roomParams.parse(request.params);
    const body = createBody.parse(request.body);
    return reply.status(201).send({ artifact: await service.createArtifact(db, actorOf(request), roomId, body) });
  });

  api.get("/rooms/:roomId/artifacts/:artifactId", async (request) => {
    const { roomId, artifactId } = artifactParams.parse(request.params);
    return { artifact: await service.getArtifact(db, actorOf(request), roomId, artifactId) };
  });

  api.get("/rooms/:roomId/artifacts/:artifactId/revisions", async (request) => {
    const { roomId, artifactId } = artifactParams.parse(request.params);
    const query = revisionsQuery.parse(request.query);
    return service.listRevisions(db, actorOf(request), roomId, artifactId, { beforeNumber: query.before, limit: query.limit });
  });

  api.get("/rooms/:roomId/artifacts/:artifactId/revisions/:revisionId", async (request) => {
    const { roomId, artifactId, revisionId } = revisionParams.parse(request.params);
    return { revision: await service.getRevision(db, actorOf(request), roomId, artifactId, revisionId) };
  });

  api.post("/rooms/:roomId/artifacts/:artifactId/revisions", async (request, reply) => {
    const { roomId, artifactId } = artifactParams.parse(request.params);
    const body = revisionBody.parse(request.body);
    return reply.status(201).send(await service.createRevision(db, actorOf(request), roomId, artifactId, body));
  });

  api.post("/rooms/:roomId/artifacts/:artifactId/revisions/:revisionId/restore", async (request, reply) => {
    const { roomId, artifactId, revisionId } = revisionParams.parse(request.params);
    const body = restoreBody.parse(request.body ?? {});
    return reply.status(201).send(await service.restoreRevision(db, actorOf(request), roomId, artifactId, revisionId, body));
  });
}
