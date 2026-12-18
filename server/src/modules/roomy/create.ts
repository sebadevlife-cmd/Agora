import { requireRoomAccess } from "../../lib/access.ts";
import type { Queryable } from "../../lib/db.ts";
import { badRequest, conflict, forbidden, notFound } from "../../lib/errors.ts";
import { newId } from "../../lib/ids.ts";
import { emit } from "../../lib/outbox.ts";
import type { Actor } from "../../lib/principal.ts";
import { activeProject, publishDesk, skillFor, taskStem } from "../desk/ownership.ts";
import type { Runtime } from "../jobs/runtime.ts";
import { MessageEvents } from "../messages/events.ts";
import * as repo from "../messages/repo.ts";
import { toMessageDto } from "../messages/service.ts";
import {
  appendMessage,
  confirmationHash,
  consumeConfirmation,
  finishRoomyAction,
  proposeConfirmation,
  recordRoomyAction,
  requireRoomyFeature
} from "./service.ts";

export interface ToolAuditContext {
  turnId: string;
  userMessageId: string;
  callKey: string;
}

interface DraftRow {
  id: string;
  org_id: string;
  user_id: string;
  kind: "message" | "document";
  target_room_id: string | null;
  title: string;
  body: string;
  status: "draft" | "published" | "discarded";
  source_action_id: string | null;
  published_target_id: string | null;
  created_at: Date;
  updated_at: Date;
}

interface EventRow {
  id: string;
  title: string;
  description: string;
  starts_at: Date;
  ends_at: Date | null;
  location: string;
  status: string;
  room_id: string | null;
  created_at: Date;
}

interface ReminderRow {
  id: string;
  text: string;
  remind_at: Date;
  status: string;
  room_id: string | null;
  created_at: Date;
}

interface TaskRow {
  id: string;
  project_id: string;
  title: string;
  status: string;
  details: string;
  owner_type: "human" | "agent" | null;
  owner_id: string | null;
  updated_at: Date;
}

interface ConfirmationRow {
  id: string;
  org_id: string;
  user_id: string;
  thread_id: string;
  action_type: string;
  target_room_id: string | null;
  summary: string;
  payload: Record<string, unknown>;
  payload_hash: string;
  status: "pending" | "confirmed" | "cancelled" | "expired" | "consumed";
  expires_at: Date;
}

const iso = (value: Date | string): string => new Date(value).toISOString();
const SHARED_ACTIONS = new Set(["message.publish", "task.create", "task.update", "document.publish"]);
const TASK_STATUSES = new Set(["pendiente", "en curso", "en revision", "bloqueado", "listo"]);

function ownerOf(actor: Actor): { orgId: string; userId: string } {
  if (actor.principal.type !== "human") throw forbidden("Roomy sólo trabaja para una persona de la organización.");
  return { orgId: actor.orgId, userId: actor.principal.id };
}

function cleanLine(value: string, max: number, label: string, min = 1): string {
  const text = value.trim().replace(/\s+/g, " ").slice(0, max);
  if (text.length < min) throw badRequest("invalid_roomy_value", `${label} necesita al menos ${min} caracteres.`);
  return text;
}

function cleanBody(value: string, max: number, label: string): string {
  const text = value.trim();
  if (text.length < 1 || text.length > max) throw badRequest("invalid_roomy_value", `${label} tiene que tener entre 1 y ${max} caracteres.`);
  return text;
}

function parseDate(value: string, label: string): Date {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) {
    throw badRequest("invalid_roomy_date", `${label} tiene que ser una fecha ISO con zona horaria.`);
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw badRequest("invalid_roomy_date", `${label} no es una fecha válida.`);
  return date;
}

function draftDto(row: DraftRow) {
  return {
    id: row.id,
    kind: row.kind,
    targetRoomId: row.target_room_id,
    title: row.title,
    body: row.body,
    status: row.status,
    publishedTargetId: row.published_target_id,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at)
  };
}

function eventDto(row: EventRow) {
  return {
    id: row.id,
    roomId: row.room_id,
    title: row.title,
    description: row.description,
    startsAt: iso(row.starts_at),
    endsAt: row.ends_at ? iso(row.ends_at) : null,
    location: row.location,
    status: row.status,
    createdAt: iso(row.created_at)
  };
}

function reminderDto(row: ReminderRow) {
  return {
    id: row.id,
    roomId: row.room_id,
    text: row.text,
    remindAt: iso(row.remind_at),
    status: row.status,
    createdAt: iso(row.created_at)
  };
}

function stringField(payload: Record<string, unknown>, key: string): string {
  const value = payload[key];
  if (typeof value !== "string" || !value.trim()) throw conflict("confirmation_changed", "El contenido confirmado no es válido. Pedí una confirmación nueva.");
  return value;
}

function nullableStringField(payload: Record<string, unknown>, key: string): string | null {
  const value = payload[key];
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") throw conflict("confirmation_changed", "El contenido confirmado no es válido. Pedí una confirmación nueva.");
  return value;
}

function recordField(payload: Record<string, unknown>, key: string): Record<string, unknown> {
  const value = payload[key];
  if (!value || typeof value !== "object" || Array.isArray(value)) throw conflict("confirmation_changed", "El contenido confirmado no es válido. Pedí una confirmación nueva.");
  return value as Record<string, unknown>;
}

async function ownerName(q: Queryable, actor: Actor): Promise<string> {
  const [row] = await q.query<{ name: string }>("SELECT name FROM app_user WHERE id = $1 AND org_id = $2", [actor.principal.id, actor.orgId]);
  return row?.name ?? "la persona dueña";
}

async function withImmediateAction<T>(
  runtime: Runtime,
  actor: Actor,
  ctx: ToolAuditContext,
  meta: { actionType: string; targetType: string; summary: string; args: Record<string, unknown>; targetRoomId?: string | null },
  fn: (q: Queryable, actionId: string) => Promise<{ result: T; targetId: string; resultSummary: string }>
) {
  return runtime.db.tx(async (q) => {
    const action = await recordRoomyAction(q, actor, {
      requestKey: ctx.callKey,
      actionType: meta.actionType,
      messageId: ctx.userMessageId,
      targetRoomId: meta.targetRoomId ?? null,
      targetType: meta.targetType,
      status: "proposed",
      summary: meta.summary,
      args: meta.args
    });
    const executed = await fn(q, action.id);
    const finished = await finishRoomyAction(q, actor, action.id, {
      status: "executed",
      resultSummary: executed.resultSummary.slice(0, 1000),
      targetType: meta.targetType,
      targetId: executed.targetId
    });
    return {
      ...executed.result,
      actionId: finished.id,
      actionStatus: "executed" as const,
      targetId: executed.targetId
    };
  });
}

async function proposeAction(
  q: Queryable,
  actor: Actor,
  ctx: ToolAuditContext,
  meta: { actionType: string; targetType: string; targetRoomId?: string | null; summary: string; payload: Record<string, unknown> }
) {
  const expiresAt = new Date(Date.now() + 15 * 60_000);
  const confirmation = await proposeConfirmation(q, actor, {
    actionType: meta.actionType,
    targetRoomId: meta.targetRoomId ?? null,
    summary: meta.summary.slice(0, 1000),
    payload: meta.payload,
    expiresAt
  });
  const action = await recordRoomyAction(q, actor, {
    requestKey: ctx.callKey,
    actionType: meta.actionType,
    messageId: ctx.userMessageId,
    targetRoomId: meta.targetRoomId ?? null,
    targetType: meta.targetType,
    status: "pending_confirmation",
    summary: meta.summary.slice(0, 1000),
    args: meta.payload,
    confirmationId: confirmation.id
  });
  return {
    requiresConfirmation: true,
    confirmationId: confirmation.id,
    payloadHash: confirmation.payloadHash,
    expiresAt: confirmation.expiresAt,
    summary: confirmation.summary,
    actionId: action.id,
    actionStatus: action.status
  };
}

export async function draftMessage(
  runtime: Runtime,
  actor: Actor,
  ctx: ToolAuditContext,
  input: { text: string; roomId?: string | null; title?: string }
) {
  const { db } = runtime;
  await requireRoomyFeature(db, actor, "create");
  const text = cleanBody(input.text, 11000, "El mensaje");
  const title = input.title ? cleanLine(input.title, 160, "El título") : "";
  if (input.roomId) await requireRoomAccess(db, actor, input.roomId, "read");
  const args = { text, roomId: input.roomId ?? null, title };
  return withImmediateAction(runtime, actor, ctx, {
    actionType: "message.draft",
    targetType: "roomy_draft",
    targetRoomId: input.roomId ?? null,
    summary: "Redactar un borrador de mensaje",
    args
  }, async (q, actionId) => {
    const [row] = await q.query<DraftRow>(
      `INSERT INTO roomy_draft (id, org_id, user_id, kind, target_room_id, title, body, source_action_id)
       VALUES ($1, $2, $3, 'message', $4, $5, $6, $7) RETURNING *`,
      [newId(), actor.orgId, actor.principal.id, input.roomId ?? null, title, text, actionId]
    );
    return { result: { draft: draftDto(row!) }, targetId: row!.id, resultSummary: "Borrador de mensaje guardado." };
  });
}

export async function createEvent(
  runtime: Runtime,
  actor: Actor,
  ctx: ToolAuditContext,
  input: { title: string; startsAt: string; endsAt?: string | null; description?: string; location?: string; roomId?: string | null }
) {
  const { db } = runtime;
  await requireRoomyFeature(db, actor, "create");
  const title = cleanLine(input.title, 200, "El título del evento");
  const description = input.description ? cleanBody(input.description, 8000, "La descripción") : "";
  const location = input.location ? cleanLine(input.location, 300, "El lugar") : "";
  const startsAt = parseDate(input.startsAt, "El inicio");
  const endsAt = input.endsAt ? parseDate(input.endsAt, "El fin") : null;
  if (endsAt && endsAt.getTime() < startsAt.getTime()) throw badRequest("invalid_roomy_date", "El evento no puede terminar antes de empezar.");
  if (input.roomId) await requireRoomAccess(db, actor, input.roomId, "read");
  const args = { title, description, startsAt: startsAt.toISOString(), endsAt: endsAt?.toISOString() ?? null, location, roomId: input.roomId ?? null };
  return withImmediateAction(runtime, actor, ctx, {
    actionType: "event.create",
    targetType: "roomy_event",
    targetRoomId: input.roomId ?? null,
    summary: `Crear el evento «${title.slice(0, 120)}»`,
    args
  }, async (q, actionId) => {
    const [row] = await q.query<EventRow>(
      `INSERT INTO roomy_event (id, org_id, user_id, room_id, title, description, starts_at, ends_at, location, source_action_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
      [newId(), actor.orgId, actor.principal.id, input.roomId ?? null, title, description, startsAt, endsAt, location, actionId]
    );
    return { result: { event: eventDto(row!) }, targetId: row!.id, resultSummary: "Evento local guardado en la agenda de Roomy." };
  });
}

export async function createReminder(
  runtime: Runtime,
  actor: Actor,
  ctx: ToolAuditContext,
  input: { text: string; remindAt: string; roomId?: string | null }
) {
  const { db } = runtime;
  await requireRoomyFeature(db, actor, "create");
  const text = cleanBody(input.text, 1000, "El recordatorio");
  const remindAt = parseDate(input.remindAt, "La fecha del recordatorio");
  if (remindAt.getTime() <= Date.now()) throw badRequest("invalid_roomy_date", "El recordatorio tiene que ser para una fecha futura.");
  if (input.roomId) await requireRoomAccess(db, actor, input.roomId, "read");
  const args = { text, remindAt: remindAt.toISOString(), roomId: input.roomId ?? null };
  return withImmediateAction(runtime, actor, ctx, {
    actionType: "reminder.create",
    targetType: "roomy_reminder",
    targetRoomId: input.roomId ?? null,
    summary: `Crear el recordatorio «${text.slice(0, 120)}»`,
    args
  }, async (q, actionId) => {
    const [row] = await q.query<ReminderRow>(
      `INSERT INTO roomy_reminder (id, org_id, user_id, room_id, text, remind_at, source_action_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
      [newId(), actor.orgId, actor.principal.id, input.roomId ?? null, text, remindAt, actionId]
    );
    return { result: { reminder: reminderDto(row!) }, targetId: row!.id, resultSummary: "Recordatorio local guardado." };
  });
}

export async function createDocument(
  runtime: Runtime,
  actor: Actor,
  ctx: ToolAuditContext,
  input: { title: string; body: string; roomId?: string | null }
) {
  const { db } = runtime;
  await requireRoomyFeature(db, actor, "create");
  const title = cleanLine(input.title, 200, "El título del documento");
  const body = cleanBody(input.body, 20000, "El documento");
  if (input.roomId) await requireRoomAccess(db, actor, input.roomId, "read");
  const args = { title, body, roomId: input.roomId ?? null };
  return withImmediateAction(runtime, actor, ctx, {
    actionType: "document.draft",
    targetType: "roomy_draft",
    targetRoomId: input.roomId ?? null,
    summary: `Armar el documento «${title.slice(0, 120)}»`,
    args
  }, async (q, actionId) => {
    const [row] = await q.query<DraftRow>(
      `INSERT INTO roomy_draft (id, org_id, user_id, kind, target_room_id, title, body, source_action_id)
       VALUES ($1, $2, $3, 'document', $4, $5, $6, $7) RETURNING *`,
      [newId(), actor.orgId, actor.principal.id, input.roomId ?? null, title, body, actionId]
    );
    return { result: { document: draftDto(row!) }, targetId: row!.id, resultSummary: "Borrador de documento guardado." };
  });
}

export async function listCreations(q: Queryable, actor: Actor) {
  const owner = ownerOf(actor);
  await requireRoomyFeature(q, actor, "read");
  const [drafts, events, reminders] = await Promise.all([
    q.query<DraftRow>("SELECT * FROM roomy_draft WHERE org_id = $1 AND user_id = $2 ORDER BY created_at DESC, id DESC LIMIT 100", [owner.orgId, owner.userId]),
    q.query<EventRow>("SELECT * FROM roomy_event WHERE org_id = $1 AND user_id = $2 ORDER BY starts_at ASC, id LIMIT 100", [owner.orgId, owner.userId]),
    q.query<ReminderRow>("SELECT * FROM roomy_reminder WHERE org_id = $1 AND user_id = $2 ORDER BY remind_at ASC, id LIMIT 100", [owner.orgId, owner.userId])
  ]);
  return {
    drafts: drafts.filter((row) => row.kind === "message").map(draftDto),
    documents: drafts.filter((row) => row.kind === "document").map(draftDto),
    events: events.map(eventDto),
    reminders: reminders.map(reminderDto)
  };
}

export async function proposePublishMessage(
  runtime: Runtime,
  actor: Actor,
  ctx: ToolAuditContext,
  input: { draftId?: string | null; roomId?: string | null; text?: string }
) {
  return runtime.db.tx(async (q) => {
    await requireRoomyFeature(q, actor, "create");
    await requireRoomyFeature(q, actor, "room_write");
    let roomId = input.roomId ?? null;
    let text = input.text?.trim() ?? "";
    let draft: DraftRow | undefined;
    if (input.draftId) {
      const [row] = await q.query<DraftRow>(
        "SELECT * FROM roomy_draft WHERE id = $1 AND org_id = $2 AND user_id = $3 AND kind = 'message' FOR UPDATE",
        [input.draftId, actor.orgId, actor.principal.id]
      );
      if (!row) throw notFound("No encontramos ese borrador.");
      if (row.status !== "draft") throw conflict("draft_not_available", "Ese borrador ya no está disponible.");
      draft = row;
      if (roomId && row.target_room_id && roomId !== row.target_room_id) throw badRequest("room_mismatch", "El borrador pertenece a otra sala.");
      roomId = row.target_room_id ?? roomId;
      text = row.body;
    }
    if (!roomId) throw badRequest("room_required", "Indicá en qué sala querés publicar el mensaje.");
    if (text.length < 1 || text.length > 11000) throw badRequest("invalid_roomy_value", "El mensaje tiene que tener entre 1 y 11000 caracteres.");
    const { room } = await requireRoomAccess(q, actor, roomId, "write");
    const payload = { draftId: draft?.id ?? null, roomId, text, draftUpdatedAt: draft ? iso(draft.updated_at) : null };
    return proposeAction(q, actor, ctx, {
      actionType: "message.publish",
      targetType: "message",
      targetRoomId: roomId,
      summary: `Publicar en ${room.name} un mensaje de Roomy: «${text.slice(0, 80)}${text.length > 80 ? "…" : ""}»`,
      payload
    });
  });
}

export async function proposeCreateTask(
  runtime: Runtime,
  actor: Actor,
  ctx: ToolAuditContext,
  input: { roomId: string; projectId?: string | null; title: string; details?: string }
) {
  return runtime.db.tx(async (q) => {
    await requireRoomyFeature(q, actor, "create");
    await requireRoomyFeature(q, actor, "room_write");
    const { room } = await requireRoomAccess(q, actor, input.roomId, "write");
    const title = cleanLine(input.title, 220, "El título de la tarea", 3);
    const details = input.details?.trim().slice(0, 8000) ?? "";
    if (input.projectId) {
      const [project] = await q.query("SELECT 1 FROM desk_project WHERE id = $1 AND room_id = $2 AND org_id = $3 AND status <> 'archivado'", [input.projectId, room.id, actor.orgId]);
      if (!project) throw notFound("No encontramos ese proyecto.");
    }
    const payload = { roomId: room.id, projectId: input.projectId ?? null, title, details };
    return proposeAction(q, actor, ctx, {
      actionType: "task.create",
      targetType: "desk_task",
      targetRoomId: room.id,
      summary: `Crear la tarea «${title.slice(0, 120)}» en ${room.name}`,
      payload
    });
  });
}

export async function proposeUpdateTask(
  runtime: Runtime,
  actor: Actor,
  ctx: ToolAuditContext,
  input: { roomId: string; taskId: string; title?: string; status?: string; details?: string }
) {
  return runtime.db.tx(async (q) => {
    await requireRoomyFeature(q, actor, "create");
    await requireRoomyFeature(q, actor, "room_write");
    const { room } = await requireRoomAccess(q, actor, input.roomId, "write");
    const [task] = await q.query<TaskRow>(
      `SELECT t.id, t.project_id, t.title, t.status, t.details, t.owner_type, t.owner_id, t.updated_at
         FROM desk_task t JOIN desk_project p ON p.id = t.project_id
        WHERE t.id = $1 AND t.room_id = $2 AND p.status <> 'archivado' FOR UPDATE OF t`,
      [input.taskId, room.id]
    );
    if (!task) throw notFound("No encontramos esa tarea.");
    if (task.owner_type === "agent") throw conflict("task_agent_owned", "Roomy no actualiza tareas a cargo de un agente en esta etapa.");
    const patch: Record<string, unknown> = {};
    if (input.title !== undefined) patch.title = cleanLine(input.title, 220, "El título de la tarea", 3);
    if (input.status !== undefined) {
      if (!TASK_STATUSES.has(input.status)) throw badRequest("invalid_roomy_value", "Ese estado de tarea no existe.");
      patch.status = input.status;
    }
    if (input.details !== undefined) patch.details = input.details.replace(/\r\n/g, "\n").slice(0, 8000);
    if (!Object.keys(patch).length) throw badRequest("empty_task_update", "Indicá qué querés cambiar de la tarea.");
    const payload = {
      roomId: room.id,
      taskId: task.id,
      patch,
      expected: { title: task.title, status: task.status, details: task.details, updatedAt: iso(task.updated_at) }
    };
    return proposeAction(q, actor, ctx, {
      actionType: "task.update",
      targetType: "desk_task",
      targetRoomId: room.id,
      summary: `Actualizar la tarea «${task.title.slice(0, 120)}» en ${room.name}`,
      payload
    });
  });
}

export async function proposePublishDocument(
  runtime: Runtime,
  actor: Actor,
  ctx: ToolAuditContext,
  input: { draftId: string }
) {
  return runtime.db.tx(async (q) => {
    await requireRoomyFeature(q, actor, "create");
    await requireRoomyFeature(q, actor, "room_write");
    const [draft] = await q.query<DraftRow>(
      "SELECT * FROM roomy_draft WHERE id = $1 AND org_id = $2 AND user_id = $3 AND kind = 'document' FOR UPDATE",
      [input.draftId, actor.orgId, actor.principal.id]
    );
    if (!draft) throw notFound("No encontramos ese documento.");
    if (draft.status !== "draft") throw conflict("draft_not_available", "Ese documento ya no está disponible.");
    const payload = { draftId: draft.id, title: draft.title, body: draft.body, draftUpdatedAt: iso(draft.updated_at) };
    return proposeAction(q, actor, ctx, {
      actionType: "document.publish",
      targetType: "org_document",
      targetRoomId: null,
      summary: `Publicar el documento «${draft.title.slice(0, 120)}» en la biblioteca de la organización`,
      payload
    });
  });
}

async function runMessagePublish(q: Queryable, actor: Actor, confirmationId: string, payload: Record<string, unknown>) {
  const roomId = stringField(payload, "roomId");
  const text = stringField(payload, "text");
  const draftId = nullableStringField(payload, "draftId");
  const draftUpdatedAt = nullableStringField(payload, "draftUpdatedAt");
  let draft: DraftRow | undefined;
  if (draftId) {
    const [row] = await q.query<DraftRow>(
      "SELECT * FROM roomy_draft WHERE id = $1 AND org_id = $2 AND user_id = $3 AND kind = 'message' FOR UPDATE",
      [draftId, actor.orgId, actor.principal.id]
    );
    if (!row) throw notFound("No encontramos ese borrador.");
    if (row.status !== "draft") throw conflict("draft_not_available", "Ese borrador ya no está disponible.");
    if (row.body !== text || iso(row.updated_at) !== draftUpdatedAt || (row.target_room_id && row.target_room_id !== roomId)) {
      throw conflict("confirmation_changed", "Cambió el borrador después de confirmar. Pedí una confirmación nueva.");
    }
    draft = row;
  }
  const { room } = await requireRoomAccess(q, actor, roomId, "write");
  const from = await ownerName(q, actor);
  const fullText = `Roomy (en nombre de ${from}):\n${text}`;
  if (fullText.length > 12000) throw badRequest("invalid_roomy_value", "El mensaje final supera el máximo de la sala.");
  const inserted = await repo.insertMessage(q, {
    id: newId(), roomId: room.id, author: actor.principal, text: fullText,
    replyTo: null, attachments: [], artifactRevisionId: null, idempotencyKey: `roomy-confirm:${confirmationId}`
  });
  if (!inserted) throw conflict("message_conflict", "No pudimos publicar el mensaje. Probá de nuevo.");
  const message = toMessageDto(inserted);
  await emit(q, { orgId: actor.orgId, roomId: room.id, type: MessageEvents.created, payload: { message }, actor: actor.principal });
  if (draft) {
    await q.query(
      "UPDATE roomy_draft SET status = 'published', published_target_id = $4, updated_at = now() WHERE id = $1 AND org_id = $2 AND user_id = $3",
      [draft.id, actor.orgId, actor.principal.id, message.id]
    );
  }
  return {
    result: { message, draftId: draft?.id ?? null },
    targetType: "message",
    targetId: message.id,
    resultSummary: `Mensaje de Roomy publicado en ${room.name}.`
  };
}

async function runDocumentPublish(q: Queryable, actor: Actor, payload: Record<string, unknown>) {
  const draftId = stringField(payload, "draftId");
  const title = stringField(payload, "title");
  const body = stringField(payload, "body");
  const draftUpdatedAt = stringField(payload, "draftUpdatedAt");
  const [draft] = await q.query<DraftRow>(
    "SELECT * FROM roomy_draft WHERE id = $1 AND org_id = $2 AND user_id = $3 AND kind = 'document' FOR UPDATE",
    [draftId, actor.orgId, actor.principal.id]
  );
  if (!draft) throw notFound("No encontramos ese documento.");
  if (draft.status !== "draft") throw conflict("draft_not_available", "Ese documento ya no está disponible.");
  if (draft.body !== body || draft.title !== title || iso(draft.updated_at) !== draftUpdatedAt) {
    throw conflict("confirmation_changed", "Cambió el documento después de confirmar. Pedí una confirmación nueva.");
  }
  const from = await ownerName(q, actor);
  const fullBody = `Roomy (en nombre de ${from}):\n\n${body}`;
  if (fullBody.length > 80000) throw badRequest("invalid_roomy_value", "El documento final supera el máximo permitido.");
  const [documentRow] = await q.query<{ id: string; title: string; kind: string; body: string; created_at: Date }>(
    `INSERT INTO org_document (id, org_id, title, kind, body, created_by_type, created_by_id)
     VALUES ($1, $2, $3, 'text', $4, 'human', $5)
     RETURNING id, title, kind, body, created_at`,
    [newId(), actor.orgId, title, fullBody, actor.principal.id]
  );
  await q.query(
    "UPDATE roomy_draft SET status = 'published', published_target_id = $4, updated_at = now() WHERE id = $1 AND org_id = $2 AND user_id = $3",
    [draft.id, actor.orgId, actor.principal.id, documentRow!.id]
  );
  return {
    result: { document: { id: documentRow!.id, title: documentRow!.title, kind: documentRow!.kind, body: documentRow!.body, createdAt: iso(documentRow!.created_at) } },
    targetType: "org_document",
    targetId: documentRow!.id,
    resultSummary: `Documento «${title.slice(0, 120)}» publicado en la biblioteca.`
  };
}

async function runTaskCreate(q: Queryable, actor: Actor, payload: Record<string, unknown>) {
  const roomId = stringField(payload, "roomId");
  const title = cleanLine(stringField(payload, "title"), 220, "El título de la tarea", 3);
  const details = typeof payload.details === "string" ? payload.details.slice(0, 8000) : "";
  const { room } = await requireRoomAccess(q, actor, roomId, "write");
  let projectId: string | null;
  if (typeof payload.projectId === "string" && payload.projectId) {
    const [project] = await q.query<{ id: string }>(
      "SELECT id FROM desk_project WHERE id = $1 AND room_id = $2 AND org_id = $3 AND status <> 'archivado'",
      [payload.projectId, room.id, actor.orgId]
    );
    if (!project) throw notFound("No encontramos ese proyecto.");
    projectId = project.id;
  } else {
    const active = await activeProject(q, room.id);
    if (active) {
      projectId = active.id;
    } else {
      projectId = newId();
      await q.query(
        `INSERT INTO desk_project (id, org_id, room_id, title, coordinator_type, coordinator_id, status)
         VALUES ($1, $2, $3, 'Proyecto de la sala', 'human', $4, 'activo')`,
        [projectId, actor.orgId, room.id, actor.principal.id]
      );
    }
  }
  const stem = taskStem(title);
  if (!stem) throw badRequest("invalid_roomy_value", "El título de la tarea no es válido.");
  const [dup] = await q.query("SELECT 1 FROM desk_task WHERE project_id = $1 AND stem = $2", [projectId, stem]);
  if (dup) throw conflict("task_exists", "Ya hay una tarea con ese nombre.");
  const [sequenceRow] = await q.query<{ next: number }>("SELECT coalesce(max(sequence), 0) + 1 AS next FROM desk_task WHERE project_id = $1", [projectId]);
  const taskId = newId();
  await q.query(
    `INSERT INTO desk_task (id, project_id, room_id, title, stem, status, skill, owner_type, owner_id, sequence, details)
     VALUES ($1, $2, $3, $4, $5, 'pendiente', $6, 'human', $7, $8, $9)`,
    [taskId, projectId, room.id, title, stem, skillFor(title), actor.principal.id, Number(sequenceRow?.next ?? 1), details]
  );
  const desk = await publishDesk(q, actor, room.id);
  return {
    result: {
      task: { id: taskId, projectId, roomId: room.id, title, details, status: "pendiente", ownerType: "human", ownerId: actor.principal.id },
      desk
    },
    targetType: "desk_task",
    targetId: taskId,
    resultSummary: `Tarea «${title.slice(0, 120)}» creada en ${room.name}.`
  };
}

async function runTaskUpdate(q: Queryable, actor: Actor, payload: Record<string, unknown>) {
  const roomId = stringField(payload, "roomId");
  const taskId = stringField(payload, "taskId");
  const patch = recordField(payload, "patch");
  const expected = recordField(payload, "expected");
  const { room } = await requireRoomAccess(q, actor, roomId, "write");
  const [task] = await q.query<TaskRow>(
    `SELECT t.id, t.project_id, t.title, t.status, t.details, t.owner_type, t.owner_id, t.updated_at
       FROM desk_task t JOIN desk_project p ON p.id = t.project_id
      WHERE t.id = $1 AND t.room_id = $2 AND p.status <> 'archivado' FOR UPDATE OF t`,
    [taskId, room.id]
  );
  if (!task) throw notFound("No encontramos esa tarea.");
  if (task.owner_type === "agent") throw conflict("task_agent_owned", "Roomy no actualiza tareas a cargo de un agente en esta etapa.");
  if (task.title !== expected.title || task.status !== expected.status || task.details !== expected.details || iso(task.updated_at) !== expected.updatedAt) {
    throw conflict("confirmation_changed", "Cambió la tarea después de confirmar. Pedí una confirmación nueva.");
  }
  const nextTitle = "title" in patch ? cleanLine(String(patch.title ?? ""), 220, "El título de la tarea", 3) : task.title;
  const nextStatus = "status" in patch ? String(patch.status ?? "") : task.status;
  if (!TASK_STATUSES.has(nextStatus)) throw badRequest("invalid_roomy_value", "Ese estado de tarea no existe.");
  const nextDetails = "details" in patch ? String(patch.details ?? "").replace(/\r\n/g, "\n").slice(0, 8000) : task.details;
  let stem = taskStem(nextTitle);
  if (!stem) throw badRequest("invalid_roomy_value", "El título de la tarea no es válido.");
  if (nextTitle !== task.title) {
    const [dup] = await q.query("SELECT 1 FROM desk_task WHERE project_id = $1 AND stem = $2 AND id <> $3", [task.project_id, stem, task.id]);
    if (dup) throw conflict("task_exists", "Ya hay otra tarea con ese nombre.");
  }
  await q.query(
    "UPDATE desk_task SET title = $2, stem = $3, status = $4, details = $5 WHERE id = $1",
    [task.id, nextTitle, stem, nextStatus, nextDetails]
  );
  const desk = await publishDesk(q, actor, room.id);
  return {
    result: {
      task: { id: task.id, projectId: task.project_id, roomId: room.id, title: nextTitle, details: nextDetails, status: nextStatus },
      desk
    },
    targetType: "desk_task",
    targetId: task.id,
    resultSummary: `Tarea «${nextTitle.slice(0, 120)}» actualizada en ${room.name}.`
  };
}

/**
 * Consume una confirmación y ejecuta el contenido exacto que el dueño aprobó.
 * Todo corre en una transacción: si el contenido cambió, venció o la acción falla,
 * no se publica nada y la confirmación no queda usada a medias.
 */
export async function executeConfirmation(runtime: Runtime, actor: Actor, id: string, payloadHash: string) {
  if (actor.principal.type !== "human") throw forbidden("Roomy sólo trabaja para una persona de la organización.");
  return runtime.db.tx(async (q) => {
    await requireRoomyFeature(q, actor, "create");
    const [conf] = await q.query<ConfirmationRow>(
      "SELECT * FROM roomy_confirmation WHERE id = $1 AND org_id = $2 AND user_id = $3 FOR UPDATE",
      [id, actor.orgId, actor.principal.id]
    );
    if (!conf) throw notFound("No encontramos esa confirmación.");
    if (conf.expires_at.getTime() <= Date.now()) throw conflict("confirmation_expired", "La confirmación venció. Pedí una nueva.");
    if (!conf.payload || typeof conf.payload !== "object" || Array.isArray(conf.payload) || confirmationHash(conf.payload) !== conf.payload_hash) {
      throw conflict("confirmation_changed", "Cambió algo de lo que ibas a confirmar. Revisalo de nuevo.");
    }
    if (payloadHash !== conf.payload_hash) throw conflict("confirmation_changed", "Cambió algo de lo que ibas a confirmar. Revisalo de nuevo.");
    if (SHARED_ACTIONS.has(conf.action_type)) await requireRoomyFeature(q, actor, "room_write");
    await consumeConfirmation(q, actor, id, payloadHash);

    let outcome: { result: unknown; targetType: string; targetId: string; resultSummary: string };
    switch (conf.action_type) {
      case "message.publish": outcome = await runMessagePublish(q, actor, conf.id, conf.payload); break;
      case "document.publish": outcome = await runDocumentPublish(q, actor, conf.payload); break;
      case "task.create": outcome = await runTaskCreate(q, actor, conf.payload); break;
      case "task.update": outcome = await runTaskUpdate(q, actor, conf.payload); break;
      default: throw conflict("confirmation_unsupported", "Esa confirmación no corresponde a una acción que Roomy pueda ejecutar.");
    }

    const [action] = await q.query<{ id: string }>(
      "SELECT id FROM roomy_action WHERE confirmation_id = $1 AND org_id = $2 AND user_id = $3 ORDER BY created_at DESC LIMIT 1",
      [conf.id, actor.orgId, actor.principal.id]
    );
    const finished = action
      ? await finishRoomyAction(q, actor, action.id, {
          status: "executed",
          resultSummary: outcome.resultSummary.slice(0, 1000),
          targetType: outcome.targetType,
          targetId: outcome.targetId
        })
      : null;
    await appendMessage(q, actor, {
      role: "event",
      body: `Roomy ejecutó: ${conf.summary}`,
      turnId: newId(),
      metadata: { actionId: action?.id ?? null, confirmationId: conf.id }
    });
    return {
      confirmation: { id: conf.id, status: "consumed" as const, consumedAt: new Date().toISOString() },
      action: finished,
      result: outcome.result
    };
  });
}
