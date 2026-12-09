import { canDo, requireRoomAccess, type RoomRole, type RoomRow } from "../../lib/access.ts";
import type { Db, Queryable } from "../../lib/db.ts";
import { emit } from "../../lib/outbox.ts";
import { findPeople, personKey, type PersonDto } from "../../lib/people.ts";
import type { Actor, Principal } from "../../lib/principal.ts";
import { MeetEvents } from "./events.ts";
import type { MeetProvider } from "./providers.ts";
import { loadSettings, type MeetSettings } from "./settings.ts";
import { activeSession, loadSegments, parseIdentity, toSessionDto, type SegmentDto } from "./transcript.ts";

/** Una presencia sin señales en este lapso deja de contarse como "en la reunión". */
export const PRESENCE_WINDOW_MINUTES = 180;

export interface MeetParticipantDto {
  person: PersonDto | null;
  name: string;
  joinedAt: string | null;
  identity?: string;
  kind?: "human" | "agent" | "guest";
}

export interface MeetDto {
  provider: MeetProvider["kind"];
  roomName: string;
  joinUrl: string;
  token?: string;
  serverUrl?: string;
  expiresAt?: string;
  participants: MeetParticipantDto[];
  /** provider: el servidor de medios. webhook: lo informado por los webhooks de LiveKit. presence: quienes tocaron "Unirse". */
  participantsSource: "provider" | "webhook" | "presence";
  /** Lo que puede hacer quien pide: publicar audio/video, convocar agentes, cambiar la privacidad. */
  can: { publish: boolean; inviteAgents: boolean; manage: boolean };
  settings: MeetSettings;
  session: ReturnType<typeof toSessionDto> | null;
}

export async function meetRoomName(q: Queryable, room: Pick<RoomRow, "org_id" | "slug">): Promise<string> {
  const [org] = await q.query<{ slug: string }>("SELECT slug FROM organization WHERE id = $1", [room.org_id]);
  return `agora-${org?.slug ?? "org"}-${room.slug}`;
}

/** Sala de Ágora a partir del nombre de la sala de LiveKit (agora-<org>-<sala>). */
export async function roomByLiveKitName(q: Queryable, name: string): Promise<{ id: string; org_id: string } | undefined> {
  const [row] = await q.query<{ id: string; org_id: string }>(
    `SELECT r.id, r.org_id FROM room r JOIN organization o ON o.id = r.org_id
      WHERE 'agora-' || o.slug || '-' || r.slug = $1`,
    [name]
  );
  return row;
}

export const identityOf = (principal: Principal) => `${principal.type}:${principal.id}`;

/** Permisos de LiveKit por rol de sala: viewer entra a ver y escuchar, sin publicar. */
export function grantsForRole(role: RoomRole) {
  const publish = canDo(role, "write");
  return { canPublish: publish, canPublishData: publish, canSubscribe: true };
}

async function presenceParticipants(q: Queryable, orgId: string, roomId: string): Promise<MeetParticipantDto[]> {
  const rows = await q.query<{ principal_type: "human" | "agent"; principal_id: string; joined_at: Date }>(
    `SELECT principal_type, principal_id, joined_at FROM meet_presence
      WHERE room_id = $1 AND last_seen_at > now() - make_interval(mins => $2)
      ORDER BY joined_at`,
    [roomId, PRESENCE_WINDOW_MINUTES]
  );
  const people = await findPeople(q, orgId, rows.map((row) => ({ type: row.principal_type, id: row.principal_id })));
  return rows.flatMap((row) => {
    const person = people.get(personKey({ type: row.principal_type, id: row.principal_id }));
    return person
      ? [{ person, name: person.name, joinedAt: new Date(row.joined_at).toISOString(), identity: identityOf({ type: row.principal_type, id: row.principal_id }), kind: row.principal_type }]
      : [];
  });
}

/** Presentes según los webhooks de LiveKit (incluye invitados externos). */
export async function liveParticipants(q: Queryable, orgId: string, roomId: string): Promise<MeetParticipantDto[]> {
  const rows = await q.query<{ identity: string; kind: "human" | "agent" | "guest"; principal_type: "human" | "agent" | null; principal_id: string | null; name: string; joined_at: Date }>(
    "SELECT * FROM meet_live_participant WHERE room_id = $1 ORDER BY joined_at",
    [roomId]
  );
  const refs = rows.flatMap((row) => (row.principal_type && row.principal_id ? [{ type: row.principal_type, id: row.principal_id }] : []));
  const people = await findPeople(q, orgId, refs);
  return rows.map((row) => {
    const person = row.principal_type && row.principal_id ? people.get(personKey({ type: row.principal_type, id: row.principal_id })) ?? null : null;
    return { person, name: person?.name ?? row.name, joinedAt: new Date(row.joined_at).toISOString(), identity: row.identity, kind: row.kind };
  });
}

async function participants(q: Queryable, provider: MeetProvider, orgId: string, roomId: string, roomName: string) {
  if (provider.kind !== "livekit") return { participants: await presenceParticipants(q, orgId, roomId), participantsSource: "presence" as const };
  const live = await provider.participants(roomName);
  if (!live) return { participants: await liveParticipants(q, orgId, roomId), participantsSource: "webhook" as const };
  const refs = live.map((p) => parseIdentity(p.identity)).filter((p): p is Principal => p !== null);
  const people = await findPeople(q, orgId, refs);
  return {
    participants: live.map((p) => {
      const ref = parseIdentity(p.identity);
      const person = ref ? people.get(personKey(ref)) ?? null : null;
      const kind: MeetParticipantDto["kind"] = ref?.type ?? "guest";
      return { person, name: person?.name ?? p.name, joinedAt: p.joinedAt, identity: p.identity, kind };
    }),
    participantsSource: "provider" as const
  };
}

export async function getMeet(q: Queryable, provider: MeetProvider, actor: Actor, roomId: string): Promise<MeetDto> {
  const { room, role } = await requireRoomAccess(q, actor, roomId);
  const roomName = await meetRoomName(q, room);
  const me = (await findPeople(q, actor.orgId, [actor.principal])).get(personKey(actor.principal));
  const grants = grantsForRole(role);
  const join = await provider.join({
    roomName,
    identity: identityOf(actor.principal),
    displayName: me?.name ?? "Participante",
    canPublish: grants.canPublish,
    grant: grants,
    metadata: { kind: actor.principal.type, roomId: room.id }
  });
  const session = await activeSession(q, room.id);
  return {
    provider: provider.kind,
    roomName,
    ...join,
    ...(await participants(q, provider, actor.orgId, room.id, roomName)),
    can: {
      publish: grants.canPublish,
      inviteAgents: provider.kind === "livekit" && canDo(role, "write") && actor.principal.type === "human",
      manage: canDo(role, "manage") && actor.principal.type === "human"
    },
    settings: await loadSettings(q, room.id),
    session: session ? toSessionDto(session) : null
  };
}

/**
 * Sin LiveKit, registra que el principal entró (o sigue) y avisa a la sala. Con LiveKit la
 * presencia la informan los webhooks: acá sólo se devuelve el token.
 */
export async function joinMeet(db: Db, provider: MeetProvider, actor: Actor, roomId: string): Promise<MeetDto> {
  if (provider.kind === "livekit") return getMeet(db, provider, actor, roomId);
  await db.tx(async (q) => {
    const { room } = await requireRoomAccess(q, actor, roomId);
    const [row] = await q.query<{ fresh: boolean }>(
      `INSERT INTO meet_presence (room_id, principal_type, principal_id) VALUES ($1, $2, $3)
       ON CONFLICT (room_id, principal_type, principal_id) DO UPDATE
         SET last_seen_at = now(),
             joined_at = CASE WHEN meet_presence.last_seen_at > now() - make_interval(mins => $4)
                              THEN meet_presence.joined_at ELSE now() END
       RETURNING (xmax = 0 OR joined_at = last_seen_at) AS fresh`,
      [room.id, actor.principal.type, actor.principal.id, PRESENCE_WINDOW_MINUTES]
    );
    if (row?.fresh) {
      const person = (await findPeople(q, actor.orgId, [actor.principal])).get(personKey(actor.principal)) ?? null;
      await emit(q, { orgId: actor.orgId, roomId: room.id, type: MeetEvents.participantJoined, payload: { participant: { person, principal: actor.principal } }, actor: actor.principal });
    }
  });
  return getMeet(db, provider, actor, roomId);
}

export async function leaveMeet(db: Db, provider: MeetProvider, actor: Actor, roomId: string): Promise<void> {
  if (provider.kind === "livekit") {
    await requireRoomAccess(db, actor, roomId);
    return;
  }
  await db.tx(async (q) => {
    const { room } = await requireRoomAccess(q, actor, roomId);
    const removed = await q.query(
      "DELETE FROM meet_presence WHERE room_id = $1 AND principal_type = $2 AND principal_id = $3 RETURNING 1",
      [room.id, actor.principal.type, actor.principal.id]
    );
    if (removed.length) {
      await emit(q, { orgId: actor.orgId, roomId: room.id, type: MeetEvents.participantLeft, payload: { principal: actor.principal }, actor: actor.principal });
    }
  });
}

export async function transcriptFor(q: Queryable, actor: Actor, roomId: string, sessionId?: string): Promise<{ session: ReturnType<typeof toSessionDto> | null; segments: SegmentDto[] }> {
  const { room } = await requireRoomAccess(q, actor, roomId);
  const [session] = sessionId
    ? await q.query<Parameters<typeof toSessionDto>[0]>("SELECT * FROM meet_session WHERE id = $1 AND room_id = $2", [sessionId, room.id])
    : await q.query<Parameters<typeof toSessionDto>[0]>("SELECT * FROM meet_session WHERE room_id = $1 ORDER BY started_at DESC LIMIT 1", [room.id]);
  if (!session) return { session: null, segments: [] };
  return { session: toSessionDto(session), segments: await loadSegments(q, session.id) };
}

export async function listSessions(q: Queryable, actor: Actor, roomId: string, limit = 20) {
  const { room } = await requireRoomAccess(q, actor, roomId);
  const rows = await q.query<Parameters<typeof toSessionDto>[0]>("SELECT * FROM meet_session WHERE room_id = $1 ORDER BY started_at DESC LIMIT $2", [room.id, limit]);
  return rows.map(toSessionDto);
}

export async function meetSnapshot(q: Queryable, provider: MeetProvider, orgId: string, roomId: string) {
  const session = await activeSession(q, roomId);
  const dispatches = await q.query<{ id: string; agent_id: string; role: string; status: string }>(
    "SELECT id, agent_id, role, status FROM meet_agent_dispatch WHERE room_id = $1 AND status IN ('requested', 'joined') ORDER BY created_at",
    [roomId]
  );
  return {
    meet: {
      provider: provider.kind,
      participants: provider.kind === "livekit" ? await liveParticipants(q, orgId, roomId) : await presenceParticipants(q, orgId, roomId),
      settings: await loadSettings(q, roomId),
      session: session ? toSessionDto(session) : null,
      transcript: session ? (await loadSegments(q, session.id)).slice(-50) : [],
      agents: dispatches.map((row) => ({ dispatchId: row.id, agentId: row.agent_id, role: row.role, status: row.status }))
    }
  };
}
