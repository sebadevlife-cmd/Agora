import { requireRoomAccess, type RoomRow } from "../../lib/access.ts";
import type { Db, Queryable } from "../../lib/db.ts";
import { emit } from "../../lib/outbox.ts";
import { findPeople, personKey, type PersonDto } from "../../lib/people.ts";
import type { Actor } from "../../lib/principal.ts";
import { MeetEvents } from "./events.ts";
export async function meetRoomName(q: Queryable, room: Pick<RoomRow, "org_id" | "slug">): Promise<string> {
  const [org] = await q.query<{ slug: string }>("SELECT slug FROM organization WHERE id = $1", [room.org_id]);
  return `agora-${org?.slug ?? "org"}-${room.slug}`;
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
      ? [{ person, name: person.name, joinedAt: new Date(row.joined_at).toISOString() }]
      : [];
  });
}

export async function joinMeet(db: Db, actor: Actor, roomId: string) {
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
  return getMeet(db, actor, roomId);
}

export async function leaveMeet(db: Db, actor: Actor, roomId: string): Promise<void> {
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

export const PRESENCE_WINDOW_MINUTES = 180;
interface MeetParticipantDto { person: PersonDto; name: string; joinedAt: string }

export async function getMeet(q: Queryable, actor: Actor, roomId: string) {
  const { room } = await requireRoomAccess(q, actor, roomId);
  const roomName = await meetRoomName(q, room);
  const name = (await findPeople(q, actor.orgId, [actor.principal])).get(personKey(actor.principal))?.name ?? "Participante";
  const displayName = encodeURIComponent(JSON.stringify(name));
  return { provider: "jitsi", roomName, joinUrl: `https://meet.jit.si/${roomName}#userInfo.displayName=${displayName}`,
    participants: await presenceParticipants(q, actor.orgId, room.id), participantsSource: "presence" };
}

export async function meetSnapshot(q: Queryable, orgId: string, roomId: string) {
  return { meet: { provider: "jitsi", participants: await presenceParticipants(q, orgId, roomId) } };
}
