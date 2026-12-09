import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireRoomAccess } from "../../lib/access.ts";
import { actorOf } from "../../lib/auth.ts";
import { AppError, forbidden } from "../../lib/errors.ts";
import type { ModuleContext } from "../../lib/module.ts";
import { runtimeOf } from "../jobs/runtime.ts";
import { meetOf } from "./context.ts";
import { cancelDispatch, inviteAgent, listDispatches } from "./dispatch.ts";
import { createGuestLink, guestJoinSchema, guestLinkSchema, joinAsGuest, listGuestLinks, revokeGuestLink } from "./guests.ts";
import * as service from "./service.ts";
import { getSettings, settingsPatchSchema, updateSettings } from "./settings.ts";
import { setTriggerMeet } from "./trigger.ts";
import { endSession, startRecording, stopRecording, webhookRoutes } from "./webhooks.ts";
import { workerRoutes } from "./worker.ts";

const roomParams = z.object({ roomId: z.string() });
const inviteBody = z.object({
  agentId: z.string().uuid().optional(),
  role: z.enum(["scribe", "specialist"]).default("specialist")
});

export async function meetRoutes(api: FastifyInstance, ctx: ModuleContext) {
  const { db } = ctx;
  const meet = meetOf(ctx);
  const runtime = runtimeOf(ctx);
  const { provider } = meet;
  setTriggerMeet(meet);

  api.get("/rooms/:roomId/meet", async (request) => {
    const { roomId } = roomParams.parse(request.params);
    return { meet: await service.getMeet(db, provider, actorOf(request), roomId) };
  });

  api.post("/rooms/:roomId/meet/join", async (request) => {
    const { roomId } = roomParams.parse(request.params);
    return { meet: await service.joinMeet(db, provider, actorOf(request), roomId) };
  });

  api.post("/rooms/:roomId/meet/leave", async (request, reply) => {
    const { roomId } = roomParams.parse(request.params);
    await service.leaveMeet(db, provider, actorOf(request), roomId);
    return reply.status(204).send();
  });

  // --- Privacidad y consentimiento --------------------------------------------------
  api.get("/rooms/:roomId/meet/settings", async (request) => {
    const { roomId } = roomParams.parse(request.params);
    return { settings: await getSettings(db, actorOf(request), roomId) };
  });

  api.put("/rooms/:roomId/meet/settings", async (request) => {
    const { roomId } = roomParams.parse(request.params);
    return { settings: await updateSettings(db, actorOf(request), roomId, settingsPatchSchema.parse(request.body)) };
  });

  // --- Transcripción y sesiones -------------------------------------------------------
  api.get("/rooms/:roomId/meet/sessions", async (request) => {
    const { roomId } = roomParams.parse(request.params);
    return { sessions: await service.listSessions(db, actorOf(request), roomId) };
  });

  api.get("/rooms/:roomId/meet/transcript", async (request) => {
    const { roomId } = roomParams.parse(request.params);
    const { sessionId } = z.object({ sessionId: z.string().uuid().optional() }).parse(request.query);
    return service.transcriptFor(db, actorOf(request), roomId, sessionId);
  });

  /** Cierra la reunión desde Ágora (útil sin webhooks): saca a todos y dispara la minuta. */
  api.post("/rooms/:roomId/meet/end", async (request) => {
    const { roomId } = roomParams.parse(request.params);
    const actor = actorOf(request);
    const { room } = await requireRoomAccess(db, actor, roomId, "write");
    if (actor.principal.type !== "human") throw forbidden("Sólo una persona puede terminar la reunión.");
    const livekitRoom = await service.meetRoomName(db, room);
    const finished = await endSession(runtime, meet, room, livekitRoom);
    return { finished: Boolean(finished), sessionId: finished?.id ?? null };
  });

  // --- Grabación (Egress) ------------------------------------------------------------
  api.post("/rooms/:roomId/meet/recording", async (request) => {
    const { roomId } = roomParams.parse(request.params);
    const { action } = z.object({ action: z.enum(["start", "stop"]) }).parse(request.body);
    const actor = actorOf(request);
    const { room } = await requireRoomAccess(db, actor, roomId, "manage");
    if (actor.principal.type !== "human") throw forbidden("Sólo una persona puede grabar la reunión.");
    const livekitRoom = await service.meetRoomName(db, room);
    if (action === "stop") return { session: await stopRecording(db, meet, room, livekitRoom) };
    const settings = await getSettings(db, actor, roomId);
    if (!settings.recordingEnabled || !settings.recordingConsentAt) {
      throw new AppError(409, "recording_disabled", "La grabación está apagada en esta sala. Activala con el consentimiento en la privacidad de la reunión.");
    }
    if (!provider.api || !meet.env.egress) {
      throw new AppError(409, "egress_unavailable", "Para grabar hace falta LiveKit con Egress y un bucket S3 (S3_BUCKET, S3_ACCESS_KEY, S3_SECRET_KEY).");
    }
    const session = await startRecording(db, meet, room, livekitRoom);
    if (!session) throw new AppError(409, "meeting_not_active", "No hay una reunión en curso para grabar.");
    return { session };
  });

  // --- Agentes en la reunión ----------------------------------------------------------
  api.get("/rooms/:roomId/meet/agents", async (request) => {
    const { roomId } = roomParams.parse(request.params);
    return { dispatches: await listDispatches(db, actorOf(request), roomId) };
  });

  api.post("/rooms/:roomId/meet/agents", async (request, reply) => {
    const { roomId } = roomParams.parse(request.params);
    const { dispatch, created } = await inviteAgent(db, meet, actorOf(request), roomId, inviteBody.parse(request.body ?? {}));
    return reply.status(created ? 201 : 200).send({ dispatch });
  });

  api.delete("/rooms/:roomId/meet/agents/:dispatchId", async (request) => {
    const { roomId, dispatchId } = z.object({ roomId: z.string(), dispatchId: z.string().uuid() }).parse(request.params);
    return { dispatch: await cancelDispatch(db, meet, actorOf(request), roomId, dispatchId) };
  });

  // --- Invitados externos --------------------------------------------------------------
  api.get("/rooms/:roomId/meet/guests", async (request) => {
    const { roomId } = roomParams.parse(request.params);
    return { links: await listGuestLinks(db, actorOf(request), roomId) };
  });

  api.post("/rooms/:roomId/meet/guests", async (request, reply) => {
    const { roomId } = roomParams.parse(request.params);
    const link = await createGuestLink(db, meet, actorOf(request), roomId, guestLinkSchema.parse(request.body ?? {}));
    return reply.status(201).send({ link });
  });

  api.delete("/rooms/:roomId/meet/guests/:linkId", async (request) => {
    const { roomId, linkId } = z.object({ roomId: z.string(), linkId: z.string().uuid() }).parse(request.params);
    return { link: await revokeGuestLink(db, actorOf(request), roomId, linkId) };
  });

  api.post("/meet/guest/join", { config: { public: true } }, async (request) => {
    return { meet: await joinAsGuest(db, meet, guestJoinSchema.parse(request.body)) };
  });

  await webhookRoutes(api, runtime, meet);
  await workerRoutes(api, runtime, meet);
}
