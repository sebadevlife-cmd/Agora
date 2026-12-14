import { json, one, type Queryable } from "./db.ts";
import type { Principal } from "./principal.ts";

export const OUTBOX_CHANNEL = "agora_outbox";

/**
 * Tipos de evento: "<entidad>.<verbo_en_pasado>", p. ej. message.created,
 * artifact.revision_created. Cada módulo declara los suyos en su events.ts.
 */
export interface EventInput {
  orgId: string;
  roomId: string | null;
  type: string;
  payload: unknown;
  actor?: Principal | { type: "system"; id: null } | null;
}

export interface StoredEvent {
  /** Cursor SSE: bigint serializado como string. */
  id: string;
  orgId: string;
  roomId: string | null;
  type: string;
  payload: unknown;
  actor: { type: string; id: string | null } | null;
  createdAt: string;
}

export interface OutboxRow {
  id: string;
  org_id: string;
  room_id: string | null;
  type: string;
  payload: unknown;
  actor_type: string | null;
  actor_id: string | null;
  created_at: Date;
}

export const OUTBOX_COLUMNS = "id, org_id, room_id, type, payload, actor_type, actor_id, created_at";

export function toStoredEvent(row: OutboxRow): StoredEvent {
  return {
    id: String(row.id),
    orgId: row.org_id,
    roomId: row.room_id,
    type: row.type,
    payload: row.payload,
    actor: row.actor_type ? { type: row.actor_type, id: row.actor_id } : null,
    createdAt: new Date(row.created_at).toISOString()
  };
}

/**
 * Serializa las escrituras de eventos de una sala hasta el COMMIT. Así los ids de una
 * misma sala se hacen visibles en orden y un cursor por sala nunca se saltea eventos.
 * emit() lo toma solo; llamalo antes si necesitás leer el estado de la sala con
 * garantía de orden (por ejemplo, para la instantánea SSE).
 */
export async function lockRoomStream(q: Queryable, roomId: string): Promise<void> {
  await q.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`room:${roomId}`]);
}

/** Inserta el evento en la transacción actual. Usar SIEMPRE con el Queryable de db.tx(). */
export async function emit(q: Queryable, event: EventInput): Promise<StoredEvent> {
  if (event.roomId) await lockRoomStream(q, event.roomId);
  const row = await one(
    q.query<OutboxRow>(
      `INSERT INTO event_outbox (org_id, room_id, type, payload, actor_type, actor_id)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6)
       RETURNING ${OUTBOX_COLUMNS}`,
      [event.orgId, event.roomId, event.type, json(event.payload ?? {}), event.actor?.type ?? null, event.actor?.id ?? null]
    )
  );
  // NOTIFY se entrega al confirmar la transacción; el despachador también sondea.
  await q.query("SELECT pg_notify($1, $2)", [OUTBOX_CHANNEL, event.roomId ?? ""]);
  return toStoredEvent(row);
}

export async function prunedThrough(q: Queryable): Promise<bigint> {
  const row = await one(q.query<{ pruned_through: string }>("SELECT pruned_through FROM event_outbox_state"));
  return BigInt(row.pruned_through);
}

/** Último cursor emitido; nunca baja de la marca de agua aunque la poda vacíe la tabla. */
export async function latestCursor(q: Queryable): Promise<bigint> {
  const row = await one(
    q.query<{ id: string }>(
      `SELECT GREATEST((SELECT coalesce(max(id), 0) FROM event_outbox),
                       (SELECT pruned_through FROM event_outbox_state)) AS id`
    )
  );
  return BigInt(row.id);
}

/** Borra eventos viejos y sube la marca de agua. Lo llamará el scheduler (fase 3). */
export async function pruneOutbox(db: { tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T> }, olderThan: Date) {
  return db.tx(async (q) => {
    const [row] = await q.query<{ max_id: string | null; deleted: number }>(
      `WITH deleted AS (DELETE FROM event_outbox WHERE created_at < $1 RETURNING id)
       SELECT max(id) AS max_id, count(*)::int AS deleted FROM deleted`,
      [olderThan]
    );
    if (row?.max_id) {
      await q.query("UPDATE event_outbox_state SET pruned_through = GREATEST(pruned_through, $1)", [row.max_id]);
    }
    return { deleted: row?.deleted ?? 0, prunedThrough: row?.max_id ?? null };
  });
}
