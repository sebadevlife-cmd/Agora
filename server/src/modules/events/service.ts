import { requireRoomAccess } from "../../lib/access.ts";
import type { Db, Queryable } from "../../lib/db.ts";
import type { AgoraModule } from "../../lib/module.ts";
import { latestCursor, lockRoomStream, prunedThrough } from "../../lib/outbox.ts";
import type { Actor } from "../../lib/principal.ts";

export type SnapshotReason = "initial" | "invalid_cursor" | "expired_cursor" | "future_cursor" | "too_far_behind";

export type ResumePlan = { kind: "replay"; cursor: bigint } | { kind: "snapshot"; reason: SnapshotReason };

const CURSOR = /^\d{1,19}$/;

/**
 * Decide si un cliente puede reanudar desde su cursor o necesita una instantánea:
 * sin cursor, cursor inválido, podado (menor que la marca de agua), posterior al último
 * evento (base reiniciada) o con más de maxReplay eventos pendientes en la sala.
 */
export async function planResume(q: Queryable, roomId: string, lastEventId: string | undefined, maxReplay: number): Promise<ResumePlan> {
  if (lastEventId === undefined || lastEventId === "") return { kind: "snapshot", reason: "initial" };
  if (!CURSOR.test(lastEventId)) return { kind: "snapshot", reason: "invalid_cursor" };
  const cursor = BigInt(lastEventId);
  if (cursor < (await prunedThrough(q))) return { kind: "snapshot", reason: "expired_cursor" };
  if (cursor > (await latestCursor(q))) return { kind: "snapshot", reason: "future_cursor" };
  const [row] = await q.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM (
       SELECT 1 FROM event_outbox WHERE room_id = $1 AND id > $2 LIMIT $3
     ) pending`,
    [roomId, cursor.toString(), maxReplay + 1]
  );
  if ((row?.n ?? 0) > maxReplay) return { kind: "snapshot", reason: "too_far_behind" };
  return { kind: "replay", cursor };
}

export interface RoomSnapshot {
  /** Cursor desde el que hay que seguir escuchando: todo evento posterior es nuevo. */
  cursor: string;
  [part: string]: unknown;
}

/**
 * Estado consistente de la sala + cursor. Bloquea el stream de la sala para que ningún
 * evento de la sala quede a medio confirmar: lo que no se ve acá llega con id > cursor.
 */
export async function buildSnapshot(db: Db, modules: readonly AgoraModule[], actor: Actor, roomId: string): Promise<RoomSnapshot> {
  return db.tx(async (q) => {
    await lockRoomStream(q, roomId);
    const { room, role } = await requireRoomAccess(q, actor, roomId);
    const cursor = await latestCursor(q);
    const snapshot: RoomSnapshot = { cursor: cursor.toString() };
    for (const module of modules) {
      if (module.roomSnapshot) Object.assign(snapshot, await module.roomSnapshot(q, { actor, room, role }));
    }
    return snapshot;
  });
}
