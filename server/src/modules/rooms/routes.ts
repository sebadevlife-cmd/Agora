import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { roomRoles } from "../../lib/access.ts";
import { actorOf } from "../../lib/auth.ts";
import type { ModuleContext } from "../../lib/module.ts";
import { principalSchema, principalTypes } from "../../lib/principal.ts";
import * as service from "./service.ts";

const roomParams = z.object({ roomId: z.string() });

const memberInput = principalSchema.extend({ role: z.enum(roomRoles).optional() });

const createBody = z.object({
  name: z.string().trim().min(1).max(80),
  kind: z.enum(["department", "project"]).optional(),
  icon: z.string().trim().regex(/^[a-z0-9-]{1,40}$/).optional(),
  description: z.string().trim().max(500).optional(),
  slug: z.string().trim().max(60).optional(),
  spaceId: z.string().uuid().optional(),
  members: z.array(memberInput).max(50).optional()
});

const listQuery = z.object({
  includeArchived: z.enum(["true", "false"]).optional().transform((value) => value === "true")
});

const inviteBody = z.object({ members: z.array(memberInput).min(1).max(50) });

const memberParams = roomParams.extend({ principalType: z.enum(principalTypes), principalId: z.string().uuid() });

export async function roomRoutes(api: FastifyInstance, { db }: ModuleContext) {
  api.get("/rooms", async (request) => {
    const query = listQuery.parse(request.query);
    return { rooms: await service.listRooms(db, actorOf(request), { includeArchived: query.includeArchived }) };
  });

  api.post("/rooms", async (request, reply) => {
    const body = createBody.parse(request.body);
    return reply.status(201).send(await service.createRoom(db, actorOf(request), body));
  });

  api.get("/rooms/:roomId", async (request) => {
    const { roomId } = roomParams.parse(request.params);
    return { room: await service.getRoom(db, actorOf(request), roomId) };
  });

  api.get("/org/rooms", async (request) => {
    return { rooms: await service.listOrgRooms(db, actorOf(request)) };
  });

  api.delete("/rooms/:roomId", async (request, reply) => {
    const { roomId } = roomParams.parse(request.params);
    await service.deleteRoom(db, actorOf(request), roomId);
    return reply.status(204).send();
  });

  api.post("/rooms/:roomId/archive", async (request) => {
    const { roomId } = roomParams.parse(request.params);
    return { room: await service.archiveRoom(db, actorOf(request), roomId) };
  });

  api.get("/rooms/:roomId/members", async (request) => {
    const { roomId } = roomParams.parse(request.params);
    return { members: await service.listMembers(db, actorOf(request), roomId) };
  });

  api.post("/rooms/:roomId/members", async (request, reply) => {
    const { roomId } = roomParams.parse(request.params);
    const body = inviteBody.parse(request.body);
    return reply.status(201).send(await service.addMembers(db, actorOf(request), roomId, body.members));
  });

  api.delete("/rooms/:roomId/members/:principalType/:principalId", async (request, reply) => {
    const params = memberParams.parse(request.params);
    await service.removeMember(db, actorOf(request), params.roomId, { type: params.principalType, id: params.principalId });
    return reply.status(204).send();
  });
}
