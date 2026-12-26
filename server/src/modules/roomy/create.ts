import { requireRoomAccess } from "../../lib/access.ts";
import { json, type Queryable } from "../../lib/db.ts";
import { AppError, badRequest, conflict, forbidden, notFound } from "../../lib/errors.ts";
import { newId } from "../../lib/ids.ts";
import { emit } from "../../lib/outbox.ts";
import type { Actor } from "../../lib/principal.ts";
import { Pseudonymizer } from "../agents/pii.ts";
import { activeProject, publishDesk, skillFor, taskStem } from "../desk/ownership.ts";
import type { Runtime } from "../jobs/runtime.ts";
import { MessageEvents } from "../messages/events.ts";
import * as repo from "../messages/repo.ts";
import { toMessageDto } from "../messages/service.ts";
import {
  appendMessage,
  confirmationHash,
  consumeConfirmation,
  ensureProfile,
  finishRoomyAction,
  getOrgFeatures,
  proposeConfirmation,
  recordRoomyAction,
  requireRoomyFeature,
  updateOwnFeatures
} from "./service.ts";
import { ROOMY_FEATURES, type RoomyFeature } from "./constants.ts";
import { checkWakeLimits, estimateWakeCost, requireWakeAgent, runWake } from "./wake.ts";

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
  owner_type: "human" | null;
  owner_id: string | null;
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
const SHARED_ACTIONS = new Set(["message.publish", "task.create", "task.update", "document.publish", "room.summary", "followup.create", "handoff.propose", "event.create"]);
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
    owner: row.owner_id ? { type: row.owner_type ?? "human", id: row.owner_id } : null,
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

async function requireHumanRoomMember(q: Queryable, orgId: string, roomId: string, userId: string): Promise<{ id: string; name: string }> {
  const [member] = await q.query<{ id: string; name: string }>(
    `SELECT u.id, u.name
       FROM room_membership m
       JOIN app_user u ON u.id = m.principal_id AND u.org_id = $3
      WHERE m.room_id = $1 AND m.principal_type = 'human' AND m.principal_id = $2 AND u.disabled_at IS NULL`,
    [roomId, userId, orgId]
  );
  if (!member) throw notFound("No encontramos a esa persona en la sala.");
  return member;
}

async function publishRoomyMessage(
  q: Queryable,
  actor: Actor,
  roomId: string,
  text: string,
  confirmationId: string,
  header?: string,
  handoff = false
) {
  const { room } = await requireRoomAccess(q, actor, roomId, "write");
  const from = await ownerName(q, actor);
  const fullText = header ? `Roomy (en nombre de ${from}) — ${header}:\n${text}` : `Roomy (en nombre de ${from}):\n${text}`;
  if (fullText.length > 12000) throw badRequest("invalid_roomy_value", "El mensaje final supera el máximo de la sala.");
  const inserted = await repo.insertMessage(q, {
    ...(handoff ? { direction: { role: "handoff" as const, phase: "running" as const } } : {}),
    id: newId(), roomId: room.id, author: actor.principal, text: fullText,
    replyTo: null, attachments: [], artifactRevisionId: null, idempotencyKey: `roomy-confirm:${confirmationId}`
  });
  if (!inserted) throw conflict("message_conflict", "No pudimos publicar el mensaje. Probá de nuevo.");
  const message = toMessageDto(inserted);
  await emit(q, { orgId: actor.orgId, roomId: room.id, type: MessageEvents.created, payload: { message }, actor: actor.principal });
  return { room, message };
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
  input: { title: string; startsAt: string; endsAt?: string | null; description?: string; location?: string; roomId?: string | null; ownerId?: string | null }
) {
  const { db } = runtime;
  await requireRoomyFeature(db, actor, "create");
  const title = cleanLine(input.title, 200, "El título del evento");
  const description = input.description ? cleanBody(input.description, 8000, "La descripción") : "";
  const location = input.location ? cleanLine(input.location, 300, "El lugar") : "";
  const startsAt = parseDate(input.startsAt, "El inicio");
  const endsAt = input.endsAt ? parseDate(input.endsAt, "El fin") : null;
  if (endsAt && endsAt.getTime() < startsAt.getTime()) throw badRequest("invalid_roomy_date", "El evento no puede terminar antes de empezar.");
  if (input.roomId) {
    return db.tx(async (q) => {
      await requireRoomyFeature(q, actor, "room_write");
      const { room } = await requireRoomAccess(q, actor, input.roomId!, "write");
      const ownerId = input.ownerId ?? actor.principal.id;
      await requireHumanRoomMember(q, actor.orgId, room.id, ownerId);
      const payload = { roomId: room.id, title, description, startsAt: startsAt.toISOString(), endsAt: endsAt?.toISOString() ?? null, location, ownerId };
      return proposeAction(q, actor, ctx, {
        actionType: "event.create",
        targetType: "roomy_event",
        targetRoomId: room.id,
        summary: `Crear el evento «${title.slice(0, 120)}» en ${room.name}`,
        payload
      });
    });
  }
  const args = { title, description, startsAt: startsAt.toISOString(), endsAt: endsAt?.toISOString() ?? null, location, roomId: null };
  return withImmediateAction(runtime, actor, ctx, {
    actionType: "event.create",
    targetType: "roomy_event",
    targetRoomId: null,
    summary: `Crear el evento «${title.slice(0, 120)}»`,
    args
  }, async (q, actionId) => {
    const [row] = await q.query<EventRow>(
      `INSERT INTO roomy_event (id, org_id, user_id, room_id, title, description, starts_at, ends_at, location, source_action_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
      [newId(), actor.orgId, actor.principal.id, null, title, description, startsAt, endsAt, location, actionId]
    );
    return { result: { event: eventDto(row!) }, targetId: row!.id, resultSummary: "Evento local guardado en la agenda privada de Roomy." };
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

export async function proposeRoomSummary(
  runtime: Runtime,
  actor: Actor,
  ctx: ToolAuditContext,
  input: { roomId: string; summary: string }
) {
  return runtime.db.tx(async (q) => {
    await requireRoomyFeature(q, actor, "create");
    await requireRoomyFeature(q, actor, "room_write");
    const { room } = await requireRoomAccess(q, actor, input.roomId, "write");
    const summary = cleanBody(input.summary, 11000, "El resumen");
    return proposeAction(q, actor, ctx, {
      actionType: "room.summary",
      targetType: "message",
      targetRoomId: room.id,
      summary: `Publicar un resumen de Roomy en ${room.name}`,
      payload: { roomId: room.id, summary }
    });
  });
}

export async function proposeFollowup(
  runtime: Runtime,
  actor: Actor,
  ctx: ToolAuditContext,
  input: { kind: "task" | "event"; roomId: string; title: string; details?: string; ownerId?: string | null; startsAt?: string; endsAt?: string | null; location?: string }
) {
  return runtime.db.tx(async (q) => {
    await requireRoomyFeature(q, actor, "create");
    await requireRoomyFeature(q, actor, "room_write");
    const { room } = await requireRoomAccess(q, actor, input.roomId, "write");
    const title = cleanLine(input.title, input.kind === "event" ? 200 : 220, "El título del seguimiento", 3);
    const ownerId = input.ownerId ?? actor.principal.id;
    const owner = await requireHumanRoomMember(q, actor.orgId, room.id, ownerId);
    if (input.kind === "task") {
      const details = input.details?.slice(0, 8000) ?? "";
      return proposeAction(q, actor, ctx, {
        actionType: "followup.create",
        targetType: "desk_task",
        targetRoomId: room.id,
        summary: `Crear una tarea de seguimiento «${title.slice(0, 120)}» en ${room.name} con dueño ${owner.name}`,
        payload: { kind: "task", roomId: room.id, title, details, ownerId }
      });
    }
    if (input.kind !== "event") throw badRequest("invalid_roomy_value", "El seguimiento tiene que ser una tarea o un evento.");
    if (!input.startsAt) throw badRequest("invalid_roomy_date", "El seguimiento como evento necesita fecha de inicio.");
    const startsAt = parseDate(input.startsAt, "El inicio");
    const endsAt = input.endsAt ? parseDate(input.endsAt, "El fin") : null;
    if (endsAt && endsAt.getTime() < startsAt.getTime()) throw badRequest("invalid_roomy_date", "El evento no puede terminar antes de empezar.");
    const details = input.details ? cleanBody(input.details, 8000, "La descripción") : "";
    const location = input.location ? cleanLine(input.location, 300, "El lugar") : "";
    return proposeAction(q, actor, ctx, {
      actionType: "followup.create",
      targetType: "roomy_event",
      targetRoomId: room.id,
      summary: `Crear un evento de seguimiento «${title.slice(0, 120)}» en ${room.name} con dueño ${owner.name}`,
      payload: { kind: "event", roomId: room.id, title, details, ownerId, startsAt: startsAt.toISOString(), endsAt: endsAt?.toISOString() ?? null, location }
    });
  });
}

const VAGUE_HANDOFF = /\b(?:eso|esto|aquello|algo|lo de siempre|lo que hablamos|lo mismo)\b/;

/** Un handoff sin objeto ni alcance claro se pregunta antes de salir de la sala. */
export function handoffAmbiguity(summary: string, scope?: string | null): string | null {
  if (scope?.trim()) return null;
  const clean = summary.trim().replace(/\s+/g, " ");
  const folded = clean.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  if (clean.length < 12 || VAGUE_HANDOFF.test(folded)) {
    return "El handoff es ambiguo: falta qué trabajo se pasa o con qué alcance. Preguntá antes de proponerlo.";
  }
  return null;
}

export async function proposeHandoff(
  runtime: Runtime,
  actor: Actor,
  ctx: ToolAuditContext,
  input: { toRoomId: string; fromRoomId?: string | null; summary: string; scope?: string | null; contextRefs?: string[] }
) {
  return runtime.db.tx(async (q) => {
    await requireRoomyFeature(q, actor, "create");
    await requireRoomyFeature(q, actor, "room_write");
    const { room: toRoom } = await requireRoomAccess(q, actor, input.toRoomId, "write");
    if (input.fromRoomId) await requireRoomAccess(q, actor, input.fromRoomId, "read");
    const summary = cleanBody(input.summary, 11000, "El handoff");
    const scope = input.scope?.trim() ? cleanLine(input.scope, 500, "El alcance") : null;
    const ambiguity = handoffAmbiguity(summary, scope);
    if (ambiguity) throw badRequest("handoff_ambiguous", ambiguity);
    const contextRefs = [...new Set((input.contextRefs ?? []).map((ref) => ref.trim().slice(0, 80)).filter(Boolean))].slice(0, 10);
    return proposeAction(q, actor, ctx, {
      actionType: "handoff.propose",
      targetType: "handoff",
      targetRoomId: toRoom.id,
      summary: `Proponer un handoff a ${toRoom.name}: «${summary.slice(0, 80)}${summary.length > 80 ? "…" : ""}»`,
      payload: { toRoomId: toRoom.id, fromRoomId: input.fromRoomId ?? null, summary, scope, contextRefs }
    });
  });
}

export async function proposeWake(
  runtime: Runtime,
  actor: Actor,
  ctx: ToolAuditContext,
  input: { roomId: string; agentId: string; reason: string }
) {
  return runtime.db.tx(async (q) => {
    await requireRoomyFeature(q, actor, "wake");
    const { room } = await requireRoomAccess(q, actor, input.roomId, "write");
    const agent = await requireWakeAgent(q, actor.orgId, room.id, input.agentId);
    const reason = cleanBody(input.reason, 1000, "El motivo");
    const estimatedCostUsd = await estimateWakeCost(runtime, q, actor.orgId, room.id, agent.id);
    await checkWakeLimits(q, actor, estimatedCostUsd);
    return proposeAction(q, actor, ctx, {
      actionType: "agent.wake",
      targetType: "roomy_wake",
      targetRoomId: room.id,
      summary: `Despertar a ${agent.name} en ${room.name}. Motivo: ${reason.slice(0, 300)}. Costo estimado: US$ ${estimatedCostUsd.toFixed(4)}`,
      payload: { roomId: room.id, agentId: agent.id, reason, estimatedCostUsd }
    });
  });
}

export async function proposeEnableFeature(
  runtime: Runtime,
  actor: Actor,
  ctx: ToolAuditContext,
  input: { feature: RoomyFeature }
) {
  if (!ROOMY_FEATURES.includes(input.feature)) throw badRequest("invalid_roomy_feature", "Esa función de Roomy no existe.");
  const { db } = runtime;
  return db.tx(async (q) => {
    const owner = ownerOf(actor);
    const [config] = await q.query<{ enabled: boolean }>("SELECT enabled FROM roomy_config WHERE org_id = $1", [owner.orgId]);
    if (!config?.enabled) throw new AppError(403, "roomy_disabled", "Roomy no está habilitado en esta organización. Pedile al administrador que lo prenda.");
    const profile = await ensureProfile(q, owner.orgId, owner.userId);
    if (!profile.enabled) throw new AppError(403, "roomy_disabled", "Roomy no está habilitado para esta persona. Pedile al administrador que lo prenda.");
    const orgFeatures = await getOrgFeatures(q, owner.orgId);
    if (!orgFeatures[input.feature]) {
      throw new AppError(403, "roomy_feature_disabled", `La función "${input.feature}" no está habilitada en la organización. Pedile al administrador que la prenda.`);
    }
    const [row] = await q.query<{ enabled: boolean }>(
      "SELECT enabled FROM roomy_feature_switch WHERE org_id = $1 AND user_id IS NOT DISTINCT FROM $2 AND feature = $3",
      [owner.orgId, owner.userId, input.feature]
    );
    if (row?.enabled) {
      return { feature: input.feature, alreadyEnabled: true };
    }
    return proposeAction(q, actor, ctx, {
      actionType: "feature.enable",
      targetType: "roomy_feature",
      targetRoomId: null,
      summary: `Prender la función "${input.feature}" para ${owner.userId}`,
      payload: { feature: input.feature }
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
  const { room, message } = await publishRoomyMessage(q, actor, roomId, text, confirmationId);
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

async function insertDeskTask(
  q: Queryable,
  actor: Actor,
  input: { roomId: string; projectId?: string | null; title: string; details: string; ownerId: string }
) {
  const { room } = await requireRoomAccess(q, actor, input.roomId, "write");
  await requireHumanRoomMember(q, actor.orgId, room.id, input.ownerId);
  const title = cleanLine(input.title, 220, "El título de la tarea", 3);
  const details = input.details.slice(0, 8000);
  let projectId: string | null;
  if (input.projectId) {
    const [project] = await q.query<{ id: string }>(
      "SELECT id FROM desk_project WHERE id = $1 AND room_id = $2 AND org_id = $3 AND status <> 'archivado'",
      [input.projectId, room.id, actor.orgId]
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
    [taskId, projectId, room.id, title, stem, skillFor(title), input.ownerId, Number(sequenceRow?.next ?? 1), details]
  );
  const desk = await publishDesk(q, actor, room.id);
  return {
    room,
    task: { id: taskId, projectId, roomId: room.id, title, details, status: "pendiente", ownerType: "human", ownerId: input.ownerId },
    desk
  };
}

async function runTaskCreate(q: Queryable, actor: Actor, payload: Record<string, unknown>) {
  const created = await insertDeskTask(q, actor, {
    roomId: stringField(payload, "roomId"),
    projectId: typeof payload.projectId === "string" ? payload.projectId : null,
    title: stringField(payload, "title"),
    details: typeof payload.details === "string" ? payload.details : "",
    ownerId: actor.principal.id
  });
  return {
    result: { task: created.task, desk: created.desk },
    targetType: "desk_task",
    targetId: created.task.id,
    resultSummary: `Tarea «${created.task.title.slice(0, 120)}» creada en ${created.room.name}.`
  };
}

async function runEventCreate(q: Queryable, actor: Actor, payload: Record<string, unknown>) {
  const roomId = stringField(payload, "roomId");
  const title = cleanLine(stringField(payload, "title"), 200, "El título del evento", 3);
  const description = typeof payload.description === "string" ? payload.description.trim().slice(0, 8000) : "";
  const location = typeof payload.location === "string" ? payload.location.trim().slice(0, 300) : "";
  const startsAt = parseDate(stringField(payload, "startsAt"), "El inicio");
  const endsAtRaw = nullableStringField(payload, "endsAt");
  const endsAt = endsAtRaw ? parseDate(endsAtRaw, "El fin") : null;
  if (endsAt && endsAt.getTime() < startsAt.getTime()) throw badRequest("invalid_roomy_date", "El evento no puede terminar antes de empezar.");
  const ownerId = nullableStringField(payload, "ownerId") ?? actor.principal.id;
  const { room } = await requireRoomAccess(q, actor, roomId, "write");
  await requireHumanRoomMember(q, actor.orgId, room.id, ownerId);
  const [row] = await q.query<EventRow>(
    `INSERT INTO roomy_event (id, org_id, user_id, room_id, title, description, starts_at, ends_at, location, owner_type, owner_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'human', $10) RETURNING *`,
    [newId(), actor.orgId, actor.principal.id, room.id, title, description, startsAt, endsAt, location, ownerId]
  );
  return {
    result: { event: eventDto(row!) },
    targetType: "roomy_event",
    targetId: row!.id,
    resultSummary: `Evento «${title.slice(0, 120)}» creado en ${room.name}.`
  };
}

async function runFollowupCreate(q: Queryable, actor: Actor, payload: Record<string, unknown>) {
  const kind = stringField(payload, "kind");
  if (kind === "task") {
    const created = await insertDeskTask(q, actor, {
      roomId: stringField(payload, "roomId"),
      title: stringField(payload, "title"),
      details: typeof payload.details === "string" ? payload.details : "",
      ownerId: stringField(payload, "ownerId")
    });
    return {
      result: { followup: { kind: "task", ...created.task, desk: created.desk } },
      targetType: "desk_task",
      targetId: created.task.id,
      resultSummary: `Seguimiento como tarea «${created.task.title.slice(0, 120)}» creado en ${created.room.name}.`
    };
  }
  if (kind === "event") {
    const outcome = await runEventCreate(q, actor, payload);
    return {
      result: { followup: { kind: "event", ...outcome.result } },
      targetType: outcome.targetType,
      targetId: outcome.targetId,
      resultSummary: `Seguimiento como evento creado: ${outcome.resultSummary}`
    };
  }
  throw conflict("confirmation_changed", "El seguimiento confirmado no es válido. Pedí una confirmación nueva.");
}

async function runRoomSummary(q: Queryable, actor: Actor, confirmationId: string, payload: Record<string, unknown>) {
  const roomId = stringField(payload, "roomId");
  const summary = cleanBody(stringField(payload, "summary"), 11000, "El resumen");
  const { room, message } = await publishRoomyMessage(q, actor, roomId, summary, confirmationId, "Resumen para la sala");
  return {
    result: { message },
    targetType: "message",
    targetId: message.id,
    resultSummary: `Resumen de Roomy publicado en ${room.name}.`
  };
}

async function runHandoff(q: Queryable, actor: Actor, confirmationId: string, payload: Record<string, unknown>) {
  const toRoomId = stringField(payload, "toRoomId");
  const fromRoomId = nullableStringField(payload, "fromRoomId");
  const summary = cleanBody(stringField(payload, "summary"), 11000, "El handoff");
  const scope = nullableStringField(payload, "scope");
  const contextRefs = Array.isArray(payload.contextRefs)
    ? payload.contextRefs.filter((ref): ref is string => typeof ref === "string").slice(0, 10) : [];
  const { room: toRoom } = await requireRoomAccess(q, actor, toRoomId, "write");
  let fromRoomName: string | null = null;
  if (fromRoomId) {
    const { room } = await requireRoomAccess(q, actor, fromRoomId, "read");
    fromRoomName = room.name;
  }
  const header = fromRoomName ? `Handoff desde ${fromRoomName}` : "Handoff";
  const { message } = await publishRoomyMessage(q, actor, toRoom.id, summary, confirmationId, header, true);
  const handoffId = newId();
  const [cap] = await q.query<{ max_cost: string | null }>("SELECT max_cost FROM room WHERE id = $1", [toRoom.id]);
  const request = {
    id: handoffId, requestId: handoffId, fromUserId: actor.principal.id, fromRoomId: fromRoomId ?? null,
    toRoomId: toRoom.id, intent: new Pseudonymizer().pseudonymize(summary), scope: scope ? new Pseudonymizer().pseudonymize(scope) : null,
    contextRefs, via: "roomy" as const,
    ...(cap?.max_cost != null ? { maxCost: Number(cap.max_cost) } : {}),
    createdAt: new Date().toISOString()
  };
  await q.query(
    `INSERT INTO roomy_handoff (id, org_id, user_id, from_room_id, to_room_id, summary, message_id, confirmation_id, request_id, request, status, result_summary)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, 'received', '')`,
    [handoffId, actor.orgId, actor.principal.id, fromRoomId, toRoom.id, summary, message.id, confirmationId, handoffId, json(request)]
  );
  return {
    result: { handoff: { id: handoffId, fromRoomId, toRoomId: toRoom.id, summary, scope, request, message } },
    targetType: "handoff",
    targetId: handoffId,
    resultSummary: `Handoff de Roomy publicado en ${toRoom.name}.`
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

async function runFeatureEnable(q: Queryable, actor: Actor, payload: Record<string, unknown>) {
  const feature = stringField(payload, "feature");
  if (!ROOMY_FEATURES.includes(feature as RoomyFeature)) throw conflict("confirmation_changed", "La función confirmada no es válida. Pedí una confirmación nueva.");
  await updateOwnFeatures(q, actor, { features: { [feature]: true } as Partial<Record<RoomyFeature, boolean>> });
  return {
    result: { feature, enabled: true },
    targetType: "roomy_feature",
    targetId: feature,
    resultSummary: `Función "${feature}" prendida para la persona.`
  };
}

/**
 * Consume una confirmación y ejecuta el contenido exacto que el dueño aprobó.
 * Todo corre en una transacción: si el contenido cambió, venció o la acción falla,
 * no se publica nada y la confirmación no queda usada a medias.
 */
export async function executeConfirmation(runtime: Runtime, actor: Actor, id: string, payloadHash: string) {
  if (actor.principal.type !== "human") throw forbidden("Roomy sólo trabaja para una persona de la organización.");
  const result = await runtime.db.tx(async (q) => {
    const [conf] = await q.query<ConfirmationRow>(
      "SELECT * FROM roomy_confirmation WHERE id = $1 AND org_id = $2 AND user_id = $3 FOR UPDATE",
      [id, actor.orgId, actor.principal.id]
    );
    if (!conf) throw notFound("No encontramos esa confirmación.");
    if (conf.action_type === "agent.wake") await requireRoomyFeature(q, actor, "wake");
    else if (conf.action_type !== "feature.enable") await requireRoomyFeature(q, actor, "create");
    if (conf.expires_at.getTime() <= Date.now()) throw conflict("confirmation_expired", "La confirmación venció. Pedí una nueva.");
    if (!conf.payload || typeof conf.payload !== "object" || Array.isArray(conf.payload) || confirmationHash(conf.payload) !== conf.payload_hash) {
      throw conflict("confirmation_changed", "Cambió algo de lo que ibas a confirmar. Revisalo de nuevo.");
    }
    if (payloadHash !== conf.payload_hash) throw conflict("confirmation_changed", "Cambió algo de lo que ibas a confirmar. Revisalo de nuevo.");
    if (SHARED_ACTIONS.has(conf.action_type)) await requireRoomyFeature(q, actor, "room_write");
    await consumeConfirmation(q, actor, id, payloadHash);

    const [action] = await q.query<{ id: string }>(
      "SELECT id FROM roomy_action WHERE confirmation_id = $1 AND org_id = $2 AND user_id = $3 ORDER BY created_at DESC LIMIT 1",
      [conf.id, actor.orgId, actor.principal.id]
    );

    let outcome: { result: unknown; targetType: string; targetId: string; resultSummary: string };
    switch (conf.action_type) {
      case "message.publish": outcome = await runMessagePublish(q, actor, conf.id, conf.payload); break;
      case "document.publish": outcome = await runDocumentPublish(q, actor, conf.payload); break;
      case "task.create": outcome = await runTaskCreate(q, actor, conf.payload); break;
      case "task.update": outcome = await runTaskUpdate(q, actor, conf.payload); break;
      case "room.summary": outcome = await runRoomSummary(q, actor, conf.id, conf.payload); break;
      case "followup.create": outcome = await runFollowupCreate(q, actor, conf.payload); break;
      case "handoff.propose": outcome = await runHandoff(q, actor, conf.id, conf.payload); break;
      case "event.create": outcome = await runEventCreate(q, actor, conf.payload); break;
      case "agent.wake": outcome = await runWake(q, runtime, actor, conf.id, conf.thread_id, conf.payload, action?.id ?? null); break;
      case "feature.enable": outcome = await runFeatureEnable(q, actor, conf.payload); break;
      default: throw conflict("confirmation_unsupported", "Esa confirmación no corresponde a una acción que Roomy pueda ejecutar.");
    }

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
  if (result.action?.actionType === "agent.wake") runtime.queue.wake();
  return result;
}
