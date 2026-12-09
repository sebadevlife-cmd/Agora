import { z } from "zod";
import { actorOf } from "../../lib/auth.ts";
import { defineModule } from "../../lib/module.ts";
import "./tools.ts";
import * as service from "./service.ts";

const roomParams = z.object({ roomId: z.string() });
const inboundBody = z.object({
  from: z.string().trim().min(8).max(24),
  name: z.string().trim().max(80).optional(),
  text: z.string().trim().min(1).max(2000)
});
const pairBody = z.object({ phone: z.string().trim().min(8).max(20) });
const replyBody = z.object({
  contactKey: z.string().trim().min(8).max(128),
  text: z.string().trim().min(1).max(1000)
});
const reactivateBody = z.object({
  list: z.string().trim().min(8).max(20_000),
  text: z.string().trim().min(1).max(1000)
});

export default defineModule({
  name: "whatsapp",
  order: 120,
  async routes(api, { db }) {
    void service.resumeSaved(db);
    service.resumeReactivation(db);
    api.get("/rooms/:roomId/whatsapp", async (request) => {
      const { roomId } = roomParams.parse(request.params);
      return { messages: await service.listMessages(db, actorOf(request), roomId) };
    });
    api.get("/rooms/:roomId/whatsapp/link", async (request) => {
      const { roomId } = roomParams.parse(request.params);
      return service.linkStatus(db, actorOf(request), roomId);
    });
    api.post("/rooms/:roomId/whatsapp/connect", async (request) => {
      const { roomId } = roomParams.parse(request.params);
      return service.startLink(db, actorOf(request), roomId);
    });
    api.post("/rooms/:roomId/whatsapp/pair", async (request) => {
      const { roomId } = roomParams.parse(request.params);
      const body = pairBody.parse(request.body);
      return service.pairLink(db, actorOf(request), roomId, body.phone);
    });
    api.post("/rooms/:roomId/whatsapp/disconnect", async (request) => {
      const { roomId } = roomParams.parse(request.params);
      return service.stopLink(db, actorOf(request), roomId);
    });
    api.post("/rooms/:roomId/whatsapp/inbound", async (request, reply) => {
      const { roomId } = roomParams.parse(request.params);
      const body = inboundBody.parse(request.body);
      return reply.status(201).send({ message: await service.receiveMessage(db, actorOf(request), roomId, body) });
    });
    api.get("/rooms/:roomId/whatsapp/leads", async (request) => {
      const { roomId } = roomParams.parse(request.params);
      return { leads: await service.listLeads(db, actorOf(request), roomId) };
    });
    api.post("/rooms/:roomId/whatsapp/reactivate", async (request, reply) => {
      const { roomId } = roomParams.parse(request.params);
      const body = reactivateBody.parse(request.body);
      const result = await service.queueReactivation(db, actorOf(request), roomId, body);
      return reply.status(202).send(result);
    });
    api.post("/rooms/:roomId/whatsapp/reply", async (request, reply) => {
      const { roomId } = roomParams.parse(request.params);
      const body = replyBody.parse(request.body);
      return reply.status(201).send({ message: await service.replyMessage(db, actorOf(request), roomId, body) });
    });
  }
});
