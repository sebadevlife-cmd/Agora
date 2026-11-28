import { actorOf } from "../../lib/auth.ts";
import { defineModule } from "../../lib/module.ts";
import { getMeet, joinMeet, leaveMeet, meetSnapshot } from "./service.ts";

export default defineModule({
  name: "meet",
  order: 120,
  async routes(api, ctx) {
    type Params = { roomId: string };
    api.get<{ Params: Params }>("/rooms/:roomId/meet", async (request) => ({
      meet: await getMeet(ctx.db, actorOf(request), request.params.roomId)
    }));
    api.post<{ Params: Params }>("/rooms/:roomId/meet/join", async (request) => ({
      meet: await joinMeet(ctx.db, actorOf(request), request.params.roomId)
    }));
    api.post<{ Params: Params }>("/rooms/:roomId/meet/leave", async (request, reply) => {
      await leaveMeet(ctx.db, actorOf(request), request.params.roomId);
      return reply.code(204).send();
    });
  },
  roomSnapshot: (q, { actor, room }) => meetSnapshot(q, actor.orgId, room.id)
});
