import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { actorOf } from "../../lib/auth.ts";
import type { ModuleContext } from "../../lib/module.ts";
import * as service from "./service.ts";

const roomParams = z.object({ roomId: z.string() });

const saveBody = z.object({
  baseVersion: z.number().int().min(0),
  markdown: z.string().max(40000).default(""),
  fields: z.unknown().optional(),
  note: z.string().trim().max(500).optional()
});

const versionsQuery = z.object({ limit: z.coerce.number().int().min(1).max(200).optional() });

export async function soulRoutes(api: FastifyInstance, { db }: ModuleContext) {
  api.get("/rooms/:roomId/soul", async (request) => {
    const { roomId } = roomParams.parse(request.params);
    return { soul: await service.getSoul(db, actorOf(request), roomId) };
  });

  api.put("/rooms/:roomId/soul", async (request) => {
    const { roomId } = roomParams.parse(request.params);
    const body = saveBody.parse(request.body);
    return { soul: await service.saveSoul(db, actorOf(request), roomId, body) };
  });

  api.delete("/rooms/:roomId/soul", async (request) => {
    const { roomId } = roomParams.parse(request.params);
    return { soul: await service.resetSoul(db, actorOf(request), roomId) };
  });

  api.get("/rooms/:roomId/soul/versions", async (request) => {
    const { roomId } = roomParams.parse(request.params);
    const query = versionsQuery.parse(request.query);
    return { versions: await service.listSoulVersions(db, actorOf(request), roomId, query.limit) };
  });

  api.get("/soul/default", async (request) => ({ soul: await service.getOrgSoul(db, actorOf(request)) }));

  api.put("/soul/default", async (request) => {
    const body = saveBody.parse(request.body);
    return { soul: await service.saveOrgSoul(db, actorOf(request), body) };
  });
}
