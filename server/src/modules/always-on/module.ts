import { z } from "zod";
import { actorOf } from "../../lib/auth.ts";
import { defineModule } from "../../lib/module.ts";
import { runtimeOf } from "../jobs/runtime.ts";
import { registerPulse } from "../schedules/module.ts";
import * as service from "./service.ts";
import { watchCiAndServer } from "./ci-watcher.ts";
import "./tools.ts";

const roomParams = z.object({ roomId: z.string(), agentId: z.string() });
const onlyRoomParams = z.object({ roomId: z.string() });
const pauseBody = z.object({ paused: z.boolean() });
const autonomyBody = z.object({ level: z.enum(["supervised", "semi", "autonomous"]) });

registerPulse(async (runtime) => {
  const result = await service.drainInbox(runtime);
  await watchCiAndServer(runtime);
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

    api.post("/rooms/:roomId/pulse/pause", async (request) => {
      const { roomId } = onlyRoomParams.parse(request.params);
      const { paused } = pauseBody.parse(request.body ?? {});
      return { pulse: await service.setRoomPaused(db, actorOf(request), roomId, paused) };
    });

    api.post("/rooms/:roomId/pulse/stop", async (request) => {
      const { roomId } = onlyRoomParams.parse(request.params);
      return service.stopRoomJobs(db, actorOf(request), roomId);
    });

    api.post("/rooms/:roomId/pulse/autonomy", async (request) => {
      const { roomId } = onlyRoomParams.parse(request.params);
      const { level } = autonomyBody.parse(request.body ?? {});
      return { pulse: await service.setRoomAutonomy(db, actorOf(request), roomId, level) };
    });
  }
});
