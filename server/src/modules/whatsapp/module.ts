import { z } from "zod";
import { actorOf } from "../../lib/auth.ts";
import { defineModule } from "../../lib/module.ts";
import * as service from "./service.ts";

const roomParams = z.object({ roomId: z.string() });
const inboundBody = z.object({
  from: z.string().trim().min(8).max(24),
  name: z.string().trim().max(80).optional(),
  text: z.string().trim().min(1).max(2000)
});
const replyBody = z.object({
  contactKey: z.string().trim().min(8).max(64),
  text: z.string().trim().min(1).max(1000)
});

export default defineModule({
  name: "whatsapp",
  order: 120,
  async routes(api, { db }) {
    api.get("/rooms/:roomId/whatsapp", async (request) => {
      const { roomId } = roomParams.parse(request.params);
      return { messages: await service.listMessages(db, actorOf(request), roomId) };
    });
    api.post("/rooms/:roomId/whatsapp/inbound", async (request, reply) => {
      const { roomId } = roomParams.parse(request.params);
      const body = inboundBody.parse(request.body);
      return reply.status(201).send({ message: await service.receiveMessage(db, actorOf(request), roomId, body) });
    });
    api.post("/rooms/:roomId/whatsapp/reply", async (request, reply) => {
      const { roomId } = roomParams.parse(request.params);
      const body = replyBody.parse(request.body);
      return reply.status(201).send({ message: await service.replyMessage(db, actorOf(request), roomId, body) });
    });
  }
});
