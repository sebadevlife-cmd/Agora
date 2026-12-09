import { requireRoomAccess } from "../../lib/access.ts";
import type { Db, Queryable } from "../../lib/db.ts";
import { AppError, badRequest, notFound } from "../../lib/errors.ts";
import { newId } from "../../lib/ids.ts";
import { emit } from "../../lib/outbox.ts";
import type { Actor, Principal } from "../../lib/principal.ts";
import type { Meet } from "./context.ts";
import { MeetEvents } from "./events.ts";
import { ensureScribeAgent, ensureRoomAgent } from "./scribe.ts";
import { meetRoomName } from "./service.ts";
import { loadSettings } from "./settings.ts";
import { revokeDispatchTokens, issueServiceToken } from "./tokens.ts";
import { activeSession } from "./transcript.ts";

export type DispatchRole = "scribe" | "specialist";

export const WORKER_SCOPES: Record<DispatchRole, string[]> = {
  scribe: ["meet.context", "meet.status", "meet.transcript"],
  specialist: ["meet.context", "meet.status", "meet.transcript", "meet.turn"]
};

interface DispatchRow {
  id: string;
  org_id: string;
  room_id: string;
  session_id: string | null;
  agent_id: string;
  role: DispatchRole;
  livekit_dispatch: string | null;
  status: "requested" | "joined" | "left" | "failed" | "cancelled";
  error: string | null;
  created_at: Date;
  joined_at: Date | null;
  left_at: Date | null;
}

export const toDispatchDto = (row: DispatchRow, agent?: { name: string; initials: string; avatar_color: string }) => ({
  id: row.id,
  roomId: row.room_id,
  sessionId: row.session_id,
  agentId: row.agent_id,
  agent: agent ? { id: row.agent_id, name: agent.name, initials: agent.initials, color: agent.avatar_color } : undefined,
  role: row.role,
  status: row.status,
  error: row.error,
  createdAt: new Date(row.created_at).toISOString(),
  joinedAt: row.joined_at ? new Date(row.joined_at).toISOString() : null,
  leftAt: row.left_at ? new Date(row.left_at).toISOString() : null
});
export type DispatchDto = ReturnType<typeof toDispatchDto>;

async function agentRow(q: Queryable, orgId: string, agentId: string) {
  const [agent] = await q.query<{ id: string; name: string; initials: string; avatar_color: string }>(
    "SELECT id, name, initials, avatar_color FROM agent WHERE id = $1 AND org_id = $2",
    [agentId, orgId]
  );
  return agent;
}

export async function listDispatches(q: Queryable, actor: Actor, roomId: string, activeOnly = true): Promise<DispatchDto[]> {
  const { room } = await requireRoomAccess(q, actor, roomId);
  const rows = await q.query<DispatchRow & { name: string; initials: string; avatar_color: string }>(
    `SELECT d.*, a.name, a.initials, a.avatar_color FROM meet_agent_dispatch d JOIN agent a ON a.id = d.agent_id
      WHERE d.room_id = $1 ${activeOnly ? "AND d.status IN ('requested', 'joined')" : ""}
      ORDER BY d.created_at DESC LIMIT 50`,
    [room.id]
  );
  return rows.map((row) => toDispatchDto(row, row));
}

export interface DispatchRequest {
  orgId: string;
  roomId: string;
  agentId: string;
  role: DispatchRole;
  requestedBy: EventActor;
}

/**
 * Pide a LiveKit que mande el worker de voz a la sala (dispatch explícito por nombre de
 * agente) con la metadata que necesita para volver a Ágora: sala, agente, rol y un token
 * de servicio acotado a esa visita.
 */
export async function dispatchAgent(db: Db, meet: Meet, input: DispatchRequest): Promise<{ dispatch: DispatchDto; created: boolean }> {
  const api = meet.provider.api;
  if (meet.provider.kind !== "livekit" || !api) {
    throw new AppError(409, "livekit_required", "Para sumar agentes por voz hace falta configurar LiveKit (LIVEKIT_URL, LIVEKIT_API_KEY y LIVEKIT_API_SECRET).");
  }
  const prepared = await db.tx(async (q) => {
    const [room] = await q.query<{ id: string; org_id: string; slug: string; archived_at: Date | null }>(
      "SELECT id, org_id, slug, archived_at FROM room WHERE id = $1 AND org_id = $2",
      [input.roomId, input.orgId]
    );
    if (!room) throw notFound("No encontramos esa sala.");
    if (room.archived_at) throw new AppError(409, "room_archived", "La sala está archivada.");
    const settings = await loadSettings(q, room.id);
    if (!settings.transcriptionEnabled) {
      throw new AppError(409, "transcription_disabled", "La transcripción está apagada en esta sala: los agentes no pueden escuchar la reunión.");
    }
    const agent = await agentRow(q, input.orgId, input.agentId);
    if (!agent) throw notFound("No encontramos ese agente.");
    const [member] = await q.query<{ role: string }>(
      "SELECT role FROM room_membership WHERE room_id = $1 AND principal_type = 'agent' AND principal_id = $2",
      [room.id, agent.id]
    );
    if (!member || member.role !== "agent") throw badRequest("agent_not_in_room", `${agent.name} no participa de esta sala como agente.`);
    const [existing] = await q.query<DispatchRow>(
      "SELECT * FROM meet_agent_dispatch WHERE room_id = $1 AND agent_id = $2 AND status IN ('requested', 'joined') ORDER BY created_at DESC LIMIT 1",
      [room.id, agent.id]
    );
    if (existing) return { existing: toDispatchDto(existing, agent) };
    const session = await activeSession(q, room.id);
    const [row] = await q.query<DispatchRow>(
      `INSERT INTO meet_agent_dispatch (id, org_id, room_id, session_id, agent_id, role, requested_by_type, requested_by_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
      [newId(), input.orgId, room.id, session?.id ?? null, agent.id, input.role,
        input.requestedBy.type === "system" ? null : input.requestedBy.type, input.requestedBy.id]
    );
    const token = await issueServiceToken(q, {
      orgId: input.orgId, roomId: room.id, agentId: agent.id, dispatchId: row!.id,
      scopes: WORKER_SCOPES[input.role], ttlMinutes: meet.env.serviceTokenTtlMinutes
    });
    return { row: row!, agent, token, livekitRoom: await meetRoomName(q, room), settings };
  });
  if ("existing" in prepared) return { dispatch: prepared.existing!, created: false };

  const { row, agent, token, livekitRoom, settings } = prepared;
  const metadata = JSON.stringify({
    orgId: input.orgId,
    roomId: input.roomId,
    agentId: agent.id,
    agentName: agent.name,
    role: input.role,
    dispatchId: row.id,
    livekitRoom,
    apiUrl: meet.env.publicUrl,
    token: token.token,
    tokenExpiresAt: token.expiresAt,
    policy: settings.agentSpeakPolicy,
    language: "es"
  });
  try {
    const info = await api.createDispatch(livekitRoom, meet.env.agentName, metadata);
    const [updated] = await db.query<DispatchRow>("UPDATE meet_agent_dispatch SET livekit_dispatch = $2 WHERE id = $1 RETURNING *", [row.id, info.id]);
    const dto = toDispatchDto(updated!, agent);
    await db.tx((q) => emit(q, { orgId: input.orgId, roomId: input.roomId, type: MeetEvents.agentInvited, payload: { dispatch: dto }, actor: input.requestedBy }));
    return { dispatch: dto, created: true };
  } catch (error) {
    await db.tx(async (q) => {
      await q.query("UPDATE meet_agent_dispatch SET status = 'failed', error = $2, left_at = now() WHERE id = $1", [row.id, (error as Error).message.slice(0, 500)]);
      await revokeDispatchTokens(q, row.id);
    });
    throw error;
  }
}

/** Invitación desde la UI o el chat: cualquier persona que pueda escribir en la sala. */
export async function inviteAgent(db: Db, meet: Meet, actor: Actor, roomId: string, input: { agentId?: string; role: DispatchRole }) {
  const { room } = await requireRoomAccess(db, actor, roomId, "write");
  if (actor.principal.type !== "human") throw new AppError(403, "forbidden", "Sólo una persona puede convocar agentes a la reunión.");
  let agentId = input.agentId;
  if (input.role === "scribe") {
    agentId = await db.tx((q) => ensureScribeAgent(q, room.org_id));
    await ensureRoomAgent(db, room.org_id, room.id, agentId);
  }
  if (!agentId) throw badRequest("agent_required", "Elegí a qué agente querés sumar.");
  return dispatchAgent(db, meet, { orgId: room.org_id, roomId: room.id, agentId, role: input.role, requestedBy: actor.principal });
}

export async function cancelDispatch(db: Db, meet: Meet, actor: Actor, roomId: string, dispatchId: string): Promise<DispatchDto> {
  const { room } = await requireRoomAccess(db, actor, roomId, "write");
  const [row] = await db.query<DispatchRow>("SELECT * FROM meet_agent_dispatch WHERE id = $1 AND room_id = $2", [dispatchId, room.id]);
  if (!row) throw notFound("No encontramos esa invitación.");
  if (row.status === "requested" || row.status === "joined") {
    if (meet.provider.api) {
      const livekitRoom = await meetRoomName(db, room);
      if (row.livekit_dispatch) await meet.provider.api.deleteDispatch(livekitRoom, row.livekit_dispatch).catch(() => undefined);
      await meet.provider.api.removeParticipant(livekitRoom, `agent:${row.agent_id}`).catch(() => undefined);
    }
    await markDispatch(db, row.id, "cancelled", actor.principal);
  }
  const [updated] = await db.query<DispatchRow>("SELECT * FROM meet_agent_dispatch WHERE id = $1", [row.id]);
  return toDispatchDto(updated!, await agentRow(db, room.org_id, row.agent_id));
}

/** Cambia el estado de una visita y avisa a la sala; al salir se revoca su token. */
export type EventActor = Principal | { type: "system"; id: null };
export const SYSTEM: EventActor = { type: "system", id: null };

export async function markDispatch(db: Db, dispatchId: string, status: "joined" | "left" | "failed" | "cancelled", actor: EventActor, error?: string) {
  return db.tx(async (q) => {
    const [row] = await q.query<DispatchRow>(
      `UPDATE meet_agent_dispatch SET status = $2, error = coalesce($3, error),
              joined_at = CASE WHEN $2 = 'joined' THEN coalesce(joined_at, now()) ELSE joined_at END,
              left_at = CASE WHEN $2 <> 'joined' THEN now() ELSE left_at END
        WHERE id = $1 AND status IN ('requested', 'joined') AND status <> $2
        RETURNING *`,
      [dispatchId, status, error ?? null]
    );
    if (!row) return null;
    if (status !== "joined") await revokeDispatchTokens(q, row.id);
    await emit(q, {
      orgId: row.org_id, roomId: row.room_id,
      type: status === "joined" ? MeetEvents.agentJoined : MeetEvents.agentLeft,
      payload: { dispatch: toDispatchDto(row, await agentRow(q, row.org_id, row.agent_id)) },
      actor
    });
    return row;
  });
}

/** Al terminar la reunión, todas las visitas activas se cierran. */
export async function closeRoomDispatches(db: Db, roomId: string): Promise<void> {
  const rows = await db.query<{ id: string }>("SELECT id FROM meet_agent_dispatch WHERE room_id = $1 AND status IN ('requested', 'joined')", [roomId]);
  for (const row of rows) await markDispatch(db, row.id, "left", SYSTEM);
}

/** Busca un agente de la sala por nombre (sin tildes ni mayúsculas). */
export async function findRoomAgentByName(q: Queryable, roomId: string, name: string) {
  const fold = (text: string) => text.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim();
  const rows = await q.query<{ id: string; name: string; slug: string }>(
    `SELECT a.id, a.name, a.slug FROM room_membership m JOIN agent a ON a.id = m.principal_id
      WHERE m.room_id = $1 AND m.principal_type = 'agent' AND m.role = 'agent'`,
    [roomId]
  );
  const wanted = fold(name);
  return rows.find((row) => fold(row.name) === wanted || fold(row.slug) === wanted || fold(row.name).split(/\s+/)[0] === wanted);
}
