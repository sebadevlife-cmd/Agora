import { json, type Queryable } from "../../lib/db.ts";
import type { Principal } from "../../lib/principal.ts";

export interface ConsultationReport {
  title: string;
  text: string;
  phase: "done" | "error";
}

export interface Direction {
  consultations?: ConsultationReport[];
  role: "director" | "specialist" | "handoff";
  phase: "running" | "done" | "approval" | "error" | "budget";
  directorId?: string;
  taskId?: string;
}

export interface MessageRow {
  direction?: Direction | null;
  id: string;
  seq: string;
  room_id: string;
  author_type: "human" | "agent";
  author_id: string;
  text: string;
  reply_to: string | null;
  attachments: unknown[];
  artifact_revision_id: string | null;
  idempotency_key: string | null;
  created_at: Date;
}

export interface NewMessage {
  direction?: Direction;
  id: string;
  roomId: string;
  author: Principal;
  text: string;
  replyTo: string | null;
  attachments: unknown[];
  artifactRevisionId: string | null;
  idempotencyKey: string;
}

/** Devuelve undefined si ya existía un mensaje con esa clave en la sala. */
export async function insertMessage(q: Queryable, message: NewMessage): Promise<MessageRow | undefined> {
  const [row] = await q.query<MessageRow>(
    `INSERT INTO message (id, room_id, author_type, author_id, text, reply_to, attachments, artifact_revision_id, idempotency_key, direction)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10::jsonb)
     ON CONFLICT (room_id, idempotency_key) DO NOTHING
     RETURNING *`,
    [message.id, message.roomId, message.author.type, message.author.id, message.text, message.replyTo,
      json(message.attachments), message.artifactRevisionId, message.idempotencyKey, message.direction ? json(message.direction) : null]
  );
  return row;
}

export async function findByIdempotencyKey(q: Queryable, roomId: string, key: string): Promise<MessageRow | undefined> {
  const [row] = await q.query<MessageRow>("SELECT * FROM message WHERE room_id = $1 AND idempotency_key = $2", [roomId, key]);
  return row;
}

export async function messageExists(q: Queryable, roomId: string, messageId: string): Promise<boolean> {
  return (await q.query("SELECT 1 FROM message WHERE id = $1 AND room_id = $2", [messageId, roomId])).length > 0;
}

export async function revisionInRoom(q: Queryable, roomId: string, revisionId: string): Promise<boolean> {
  const rows = await q.query(
    `SELECT 1 FROM artifact_revision ar JOIN artifact a ON a.id = ar.artifact_id
      WHERE ar.id = $1 AND a.room_id = $2`,
    [revisionId, roomId]
  );
  return rows.length > 0;
}

/** Página descendente por seq; el servicio la invierte para entregar orden cronológico. */
export async function listMessages(q: Queryable, roomId: string, options: { beforeSeq?: string; limit: number }) {
  return q.query<MessageRow>(
    `SELECT * FROM message
      WHERE room_id = $1 AND ($2::bigint IS NULL OR seq < $2::bigint)
      ORDER BY seq DESC LIMIT $3`,
    [roomId, options.beforeSeq ?? null, options.limit]
  );
}
