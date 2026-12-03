import { z } from "zod";
import { actorOf } from "../../lib/auth.ts";
import { defineModule } from "../../lib/module.ts";
import { runtimeOf } from "../jobs/runtime.ts";
import { registerPulse } from "../schedules/module.ts";
import * as service from "./service.ts";
import "./tools.ts";

const roomParams = z.object({ roomId: z.string(), agentId: z.string() });

registerPulse(async (runtime) => {
  const result = await service.drainInbox(runtime);
  if (result.rescued) runtime.log.info({ rescued: result.rescued }, "Centinela retomó sesiones cortadas");
});

export default defineModule({
  name: "always-on",
  order: 155,
  roomSnapshot: (q, { room }) => service.roomPulse(q, room.id).then((pulse) => ({ pulse })),
  routes(api, ctx) {
    const { db } = ctx;
    runtimeOf(ctx);

    api.get("/rooms/:roomId/agents/:agentId/inbox", async (request) => {
      const { roomId, agentId } = roomParams.parse(request.params);
      return { events: await service.listInbox(db, actorOf(request), roomId, agentId) };
    });

    api.post("/rooms/:roomId/agents/:agentId/inbox", async (request, reply) => {
      const { roomId, agentId } = roomParams.parse(request.params);
      const event = await service.postInbox(db, actorOf(request), roomId, agentId, service.inboxInput.parse(request.body ?? {}));
      return reply.status(event.created ? 201 : 200).send({ event });
    });

    api.post("/rooms/:roomId/agents/:agentId/timers", async (request, reply) => {
      const { roomId, agentId } = roomParams.parse(request.params);
      const timer = await service.postTimer(db, actorOf(request), roomId, agentId, service.timerInput.parse(request.body ?? {}));
      return reply.status(timer.created ? 201 : 200).send({ timer });
    });
  }
});
