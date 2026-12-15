import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { actorOf } from "../../lib/auth.ts";
import type { ModuleContext } from "../../lib/module.ts";
import { listRoomSkills, setRoomSkills } from "./assignments.ts";
import { MAX_SKILLS_PER_ROOM } from "./loader.ts";

const roomParams = z.object({ roomId: z.string() });
const putBody = z.object({
  skills: z.array(z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}$/)).max(MAX_SKILLS_PER_ROOM)
});

export async function skillRoutes(api: FastifyInstance, { db }: ModuleContext) {
  api.get("/rooms/:roomId/skills", async (request) => {
    const { roomId } = roomParams.parse(request.params);
    return listRoomSkills(db, actorOf(request), roomId);
  });

  api.put("/rooms/:roomId/skills", async (request) => {
    const { roomId } = roomParams.parse(request.params);
    const body = putBody.parse(request.body ?? {});
    return setRoomSkills(db, actorOf(request), roomId, body.skills);
  });
}
