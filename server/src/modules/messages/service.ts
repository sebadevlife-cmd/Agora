import { requireRoomAccess } from "../../lib/access.ts";
import { isUuid, type Db, type Queryable } from "../../lib/db.ts";
import { badRequest, conflict } from "../../lib/errors.ts";
import { newId } from "../../lib/ids.ts";
import { emit } from "../../lib/outbox.ts";
import { samePrincipal, type Actor, type Principal } from "../../lib/principal.ts";
import { syncDeskMessage } from "../desk/ownership.ts";
import { linkFilesToMessage, resolveDriveAttachments } from "../drive/attachments.ts";
import { MessageEvents } from "./events.ts";
import * as repo from "./repo.ts";

export interface MessageDto {
  direction?: repo.Direction;
  id: string;
  /** Posición total en la sala; sirve de cursor para paginar. */
  seq: string;
  roomId: string;
  author: Principal;
  text: string;
  replyTo: string | null;
  attachments: unknown[];
  artifactRevisionId: string | null;
  createdAt: string;
}

export const toMessageDto = (row: repo.MessageRow): MessageDto => ({
  ...(row.direction ? { direction: row.direction } : {}),
  id: row.id,
  seq: String(row.seq),
  roomId: row.room_id,
  author: { type: row.author_type, id: row.author_id },
  text: row.text,
  replyTo: row.reply_to,
  attachments: row.attachments,
  artifactRevisionId: row.artifact_revision_id,
  createdAt: new Date(row.created_at).toISOString()
});

export interface PostMessageInput {
  idempotencyKey: string;
  replyJobId?: string;
  direction?: repo.Direction;
  text?: string;
  replyTo?: string | null;
  attachments?: unknown[];
  artifactRevisionId?: string | null;
}

function replayed(existing: repo.MessageRow, actor: Actor) {
  if (!samePrincipal({ type: existing.author_type, id: existing.author_id }, actor.principal)) {
    throw conflict("idempotency_key_reused", "Esa clave de idempotencia ya se usó para otro mensaje.");
  }
  return { message: toMessageDto(existing), created: false };
}

/**
 * Publica un mensaje una sola vez por (sala, idempotencyKey). Un reintento con la
 * misma clave devuelve el mensaje original sin emitir otro evento.
 * El runtime de agentes llama a esta misma función con un Actor de tipo agent.
 */
export async function postMessage(db: Db, actor: Actor, roomId: string, input: PostMessageInput) {
  const text = (input.text ?? "").trim();
  const attachments = input.attachments ?? [];
  if (!text && !attachments.length) throw badRequest("empty_message", "Escribí un mensaje o adjuntá un archivo.");

  return db.tx(async (q) => {
    const { room } = await requireRoomAccess(q, actor, roomId, "write");
    const existing = await repo.findByIdempotencyKey(q, room.id, input.idempotencyKey);
    if (existing) return replayed(existing, actor);

    if (input.replyTo && (!isUuid(input.replyTo) || !(await repo.messageExists(q, room.id, input.replyTo)))) {
      throw badRequest("invalid_reply", "El mensaje al que respondés no está en esta sala.");
    }
    if (input.artifactRevisionId && (!isUuid(input.artifactRevisionId) || !(await repo.revisionInRoom(q, room.id, input.artifactRevisionId)))) {
      throw badRequest("invalid_revision", "Esa versión no pertenece a una pieza de esta sala.");
    }
    const drive = await resolveDriveAttachments(q, room.id, attachments);

    const row = await repo.insertMessage(q, {
      id: newId(),
      roomId: room.id,
      author: actor.principal,
      text,
      replyTo: input.replyTo ?? null,
      attachments: drive.attachments,
      artifactRevisionId: input.artifactRevisionId ?? null,
      direction: input.direction,
      idempotencyKey: input.idempotencyKey
    });
    if (!row) {
      const winner = await repo.findByIdempotencyKey(q, room.id, input.idempotencyKey);
      if (!winner) throw conflict("idempotency_race", "No pudimos confirmar el mensaje. Probá de nuevo.");
      return replayed(winner, actor);
    }
    await linkFilesToMessage(q, drive.fileIds, row.id);
    const message = toMessageDto(row);
    const desk = input.direction?.role === "director" && !input.replyJobId ? null : await syncDeskMessage(q, {
      orgId: actor.orgId, roomId: room.id, author: actor.principal, text,
      humanCanWrite: actor.principal.type === "human"
    });
    const reply = actor.principal.type === "agent" && input.replyJobId ? { replyJobId: input.replyJobId } : {};
    await emit(q, { orgId: actor.orgId, roomId: room.id, type: MessageEvents.created, payload: { message, ...reply, ...(desk ? { desk } : {}) }, actor: actor.principal });
    return { message, created: true };
  });
}

export async function listMessages(
  q: Queryable,
  actor: Actor,
  roomId: string,
  options: { before?: string; limit?: number } = {}
) {
  const { room } = await requireRoomAccess(q, actor, roomId);
  return messagePage(q, room.id, options);
}

async function messagePage(q: Queryable, roomId: string, options: { before?: string; limit?: number }) {
  const limit = options.limit ?? 50;
  const rows = await repo.listMessages(q, roomId, { beforeSeq: options.before, limit: limit + 1 });
  const page = rows.slice(0, limit).reverse();
  return {
    messages: page.map(toMessageDto),
    nextCursor: rows.length > limit && page[0] ? String(page[0].seq) : null
  };
}

export async function messagesSnapshot(q: Queryable, roomId: string) {
  return messagePage(q, roomId, { limit: 50 });
}
