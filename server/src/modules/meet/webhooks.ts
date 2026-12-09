import type { FastifyInstance } from "fastify";
import type { Db, Queryable } from "../../lib/db.ts";
import { AppError } from "../../lib/errors.ts";
import { emit } from "../../lib/outbox.ts";
import { findPeople, personKey } from "../../lib/people.ts";
import type { Runtime } from "../jobs/runtime.ts";
import type { Meet } from "./context.ts";
import { closeRoomDispatches, dispatchAgent, markDispatch, SYSTEM } from "./dispatch.ts";
import { MeetEvents } from "./events.ts";
import { enqueueFinalize } from "./finalize.ts";
import { verifyWebhook, type WebhookEvent } from "./livekit.ts";
import { ensureRoomAgent, ensureScribeAgent } from "./scribe.ts";
import { roomByLiveKitName } from "./service.ts";
import { loadSettings } from "./settings.ts";
import { activeSession, openSession, parseIdentity, setSessionFlags, toSessionDto, type SessionRow } from "./transcript.ts";

type Room = { id: string; org_id: string };

function participantKind(identity: string): "human" | "agent" | "guest" {
  const ref = parseIdentity(identity);
  return ref?.type ?? "guest";
}

async function ensureSession(q: Queryable, room: Room, event: WebhookEvent) {
  const { session, created } = await openSession(q, { orgId: room.org_id, roomId: room.id, livekitRoom: event.room?.name ?? "", sid: event.room?.sid ?? null });
  if (created) {
    const settings = await loadSettings(q, room.id);
    const [row] = await q.query<SessionRow>("UPDATE meet_session SET transcribing = $2 WHERE id = $1 RETURNING *", [session.id, settings.transcriptionEnabled]);
    await emit(q, { orgId: room.org_id, roomId: room.id, type: MeetEvents.started, payload: { session: toSessionDto(row!) }, actor: SYSTEM });
    return { session: row!, created };
  }
  return { session, created };
}

async function participantJoined(q: Queryable, room: Room, event: WebhookEvent) {
  const identity = event.participant?.identity ?? "";
  if (!identity) return;
  const { session } = await ensureSession(q, room, event);
  const ref = parseIdentity(identity);
  const name = (event.participant?.name || identity).slice(0, 200);
  const inserted = await q.query(
    `INSERT INTO meet_live_participant (room_id, identity, session_id, kind, principal_type, principal_id, name)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (room_id, identity) DO UPDATE SET session_id = EXCLUDED.session_id, name = EXCLUDED.name
     RETURNING (xmax = 0) AS fresh`,
    [room.id, identity, session.id, participantKind(identity), ref?.type ?? null, ref?.id ?? null, name]
  );
  if (ref) {
    await q.query(
      `INSERT INTO meet_presence (room_id, principal_type, principal_id) VALUES ($1, $2, $3)
       ON CONFLICT (room_id, principal_type, principal_id) DO UPDATE SET last_seen_at = now()`,
      [room.id, ref.type, ref.id]
    );
  }
  if (!(inserted[0] as { fresh?: boolean } | undefined)?.fresh) return;
  const person = ref ? (await findPeople(q, room.org_id, [ref])).get(personKey(ref)) ?? null : null;
  await emit(q, {
    orgId: room.org_id, roomId: room.id, type: MeetEvents.participantJoined,
    payload: { participant: { person, principal: ref, identity, name: person?.name ?? name, kind: participantKind(identity) } },
    actor: ref ?? SYSTEM
  });
}

async function participantLeft(q: Queryable, room: Room, event: WebhookEvent) {
  const identity = event.participant?.identity ?? "";
  const ref = parseIdentity(identity);
  const removed = await q.query("DELETE FROM meet_live_participant WHERE room_id = $1 AND identity = $2 RETURNING 1", [room.id, identity]);
  if (ref) await q.query("DELETE FROM meet_presence WHERE room_id = $1 AND principal_type = $2 AND principal_id = $3", [room.id, ref.type, ref.id]);
  if (!removed.length) return;
  await emit(q, { orgId: room.org_id, roomId: room.id, type: MeetEvents.participantLeft, payload: { principal: ref, identity }, actor: ref ?? SYSTEM });
}

async function roomFinished(runtime: Runtime, q: Queryable, room: Room, event: WebhookEvent) {
  const sid = event.room?.sid ?? null;
  const [session] = sid
    ? await q.query<SessionRow>("SELECT * FROM meet_session WHERE livekit_sid = $1 AND status = 'active'", [sid])
    : [await activeSession(q, room.id)];
  const target = session ?? (await activeSession(q, room.id));
  await q.query("DELETE FROM meet_live_participant WHERE room_id = $1", [room.id]);
  await q.query("DELETE FROM meet_presence WHERE room_id = $1", [room.id]);
  if (!target) return null;
  const [finished] = await q.query<SessionRow>(
    "UPDATE meet_session SET status = 'finished', finished_at = now(), recording = false WHERE id = $1 AND status = 'active' RETURNING *",
    [target.id]
  );
  if (!finished) return null;
  await emit(q, { orgId: room.org_id, roomId: room.id, type: MeetEvents.finished, payload: { session: toSessionDto(finished) }, actor: SYSTEM });
  await enqueueFinalize(runtime, q, finished);
  return finished;
}

async function egressChanged(q: Queryable, room: Room, event: WebhookEvent) {
  const session = await activeSession(q, room.id);
  if (!session) return;
  const status = String(event.egressInfo?.status ?? "");
  const active = event.event !== "egress_ended" && !/COMPLETE|FAILED|ABORTED|LIMIT|[345]$/.test(status);
  if (session.recording === active) return;
  const row = await setSessionFlags(q, session.id, { recording: active, egressId: active ? event.egressInfo?.egressId ?? session.egress_id : null });
  await emit(q, { orgId: room.org_id, roomId: room.id, type: MeetEvents.recordingChanged, payload: { session: toSessionDto(row!), error: event.egressInfo?.error ?? null }, actor: SYSTEM });
}

/** Al empezar: el Escriba entra solo si la sala lo pide, y arranca la grabación si está habilitada (con consentimiento). */
async function afterStart(db: Db, meet: Meet, room: Room, livekitRoom: string) {
  const settings = await loadSettings(db, room.id);
  if (settings.scribeAutoJoin && settings.transcriptionEnabled) {
    const scribeId = await db.tx((q) => ensureScribeAgent(q, room.org_id));
    await ensureRoomAgent(db, room.org_id, room.id, scribeId);
    await dispatchAgent(db, meet, { orgId: room.org_id, roomId: room.id, agentId: scribeId, role: "scribe", requestedBy: SYSTEM });
  }
  if (settings.recordingEnabled && settings.recordingConsentAt) await startRecording(db, meet, room, livekitRoom);
}

export async function startRecording(db: Db, meet: Meet, room: Room, livekitRoom: string) {
  if (!meet.provider.api || !meet.env.egress) return null;
  const session = await activeSession(db, room.id);
  if (!session || session.recording) return session ?? null;
  const filepath = `${meet.env.egress.prefix}/${livekitRoom}/${session.id}.mp4`;
  const egressId = await meet.provider.api.startRoomCompositeEgress(livekitRoom, { filepath, s3: meet.env.egress.s3 });
  return db.tx(async (q) => {
    const row = await setSessionFlags(q, session.id, { recording: true, egressId });
    await emit(q, { orgId: room.org_id, roomId: room.id, type: MeetEvents.recordingChanged, payload: { session: toSessionDto(row!) }, actor: SYSTEM });
    return row!;
  });
}

export async function stopRecording(db: Db, meet: Meet, room: Room, livekitRoom: string) {
  const session = await activeSession(db, room.id);
  if (!session?.recording) return session ?? null;
  if (meet.provider.api && session.egress_id) await meet.provider.api.stopEgress(livekitRoom, session.egress_id).catch(() => undefined);
  return db.tx(async (q) => {
    const row = await setSessionFlags(q, session.id, { recording: false, egressId: null });
    await emit(q, { orgId: room.org_id, roomId: room.id, type: MeetEvents.recordingChanged, payload: { session: toSessionDto(row!) }, actor: SYSTEM });
    return row!;
  });
}

/** Procesa un evento ya verificado. Devuelve qué hizo (para logs y tests). */
export async function handleWebhookEvent(runtime: Runtime, meet: Meet, event: WebhookEvent): Promise<{ handled: boolean; reason?: string }> {
  const db = runtime.db;
  if (event.id) {
    const fresh = await db.query("INSERT INTO meet_webhook_event (id, event) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING 1", [event.id, event.event]);
    if (!fresh.length) return { handled: false, reason: "duplicate" };
  }
  const livekitRoom = event.room?.name ?? event.egressInfo?.roomName ?? "";
  const room = livekitRoom ? await roomByLiveKitName(db, livekitRoom) : undefined;
  if (!room) return { handled: false, reason: "unknown_room" };

  switch (event.event) {
    case "room_started": {
      const { created } = await db.tx((q) => ensureSession(q, room, event));
      if (created) await afterStart(db, meet, room, livekitRoom).catch((error) => runtime.log.warn({ err: error, roomId: room.id }, "meet: no se pudo preparar la reunión"));
      return { handled: true };
    }
    case "participant_joined": {
      let created = false;
      await db.tx(async (q) => {
        created = (await ensureSession(q, room, event)).created;
        await participantJoined(q, room, event);
      });
      if (created) await afterStart(db, meet, room, livekitRoom).catch((error) => runtime.log.warn({ err: error, roomId: room.id }, "meet: no se pudo preparar la reunión"));
      const ref = parseIdentity(event.participant?.identity ?? "");
      if (ref?.type === "agent") {
        const [dispatch] = await db.query<{ id: string }>(
          "SELECT id FROM meet_agent_dispatch WHERE room_id = $1 AND agent_id = $2 AND status = 'requested' ORDER BY created_at DESC LIMIT 1",
          [room.id, ref.id]
        );
        if (dispatch) await markDispatch(db, dispatch.id, "joined", ref);
      }
      return { handled: true };
    }
    case "participant_left": {
      await db.tx((q) => participantLeft(q, room, event));
      const ref = parseIdentity(event.participant?.identity ?? "");
      if (ref?.type === "agent") {
        const [dispatch] = await db.query<{ id: string }>(
          "SELECT id FROM meet_agent_dispatch WHERE room_id = $1 AND agent_id = $2 AND status IN ('requested', 'joined') ORDER BY created_at DESC LIMIT 1",
          [room.id, ref.id]
        );
        if (dispatch) await markDispatch(db, dispatch.id, "left", ref);
      }
      return { handled: true };
    }
    case "room_finished": {
      const finished = await db.tx((q) => roomFinished(runtime, q, room, event));
      await closeRoomDispatches(db, room.id);
      if (finished?.egress_id && meet.provider.api) await meet.provider.api.stopEgress(livekitRoom, finished.egress_id).catch(() => undefined);
      return { handled: true };
    }
    case "egress_started":
    case "egress_updated":
    case "egress_ended":
      await db.tx((q) => egressChanged(q, room, event));
      return { handled: true };
    default:
      return { handled: false, reason: "ignored_event" };
  }
}

/** Fin manual (sin webhooks, p. ej. en desarrollo): cierra la sesión activa y dispara la minuta. */
export async function endSession(runtime: Runtime, meet: Meet, room: Room & { slug?: string }, livekitRoom: string) {
  const finished = await runtime.db.tx((q) => roomFinished(runtime, q, room, { event: "room_finished", room: { name: livekitRoom } }));
  await closeRoomDispatches(runtime.db, room.id);
  if (finished?.egress_id && meet.provider.api) await meet.provider.api.stopEgress(livekitRoom, finished.egress_id).catch(() => undefined);
  return finished;
}

/** POST /meet/livekit/webhook — público, autenticado por la firma de LiveKit. */
export async function webhookRoutes(api: FastifyInstance, runtime: Runtime, meet: Meet) {
  await api.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser("*", { parseAs: "string", bodyLimit: 1024 * 1024 }, (_request, body, done) => done(null, body));
    scope.post("/meet/livekit/webhook", { config: { public: true } }, async (request) => {
      if (!meet.env.webhook) throw new AppError(404, "livekit_disabled", "LiveKit no está configurado.");
      const event = verifyWebhook(String(request.body ?? ""), request.headers.authorization, meet.env.webhook.apiKey, meet.env.webhook.apiSecret);
      const result = await handleWebhookEvent(runtime, meet, event);
      request.log.debug({ event: event.event, ...result }, "meet: webhook de LiveKit");
      return { ok: true, ...result };
    });
  });
}