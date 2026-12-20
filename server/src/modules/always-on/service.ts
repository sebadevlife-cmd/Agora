import { z } from "zod";
import { requireRoomAccess } from "../../lib/access.ts";
import { isUuid, type Db, type Queryable } from "../../lib/db.ts";
import { badRequest, forbidden, notFound } from "../../lib/errors.ts";
import { newId } from "../../lib/ids.ts";
import { emit } from "../../lib/outbox.ts";
import type { Actor } from "../../lib/principal.ts";
import { findPeople, personKey } from "../../lib/people.ts";
import { activeTaskOf, agentWakes, editDeskTask } from "../desk/ownership.ts";
import { blockAndAlert, raiseAlert, resolveUnblocked } from "../alerts/service.ts";
import { afterTaskTurn, sweepAlerts, TASK_WAKES } from "../alerts/lifecycle.ts";
import { expireOverdueApprovals } from "../tools/service.ts";
import { releaseStaleDeployRuns } from "../../packs/ai-factory/deploy-runs.ts";
import { blockedAlertText, blockNote, type BlockedItem } from "./blocked-alerts.ts";
import { agentHasTools, holderOfTools, toolsForTask } from "./task-tools.ts";
import { registerContextProvider } from "../agents/context.ts";
import { runAgent, stripToolEcho } from "../agents/runtime.ts";
import { registerJobHandler, type JobRow } from "../jobs/queue.ts";
import type { Runtime } from "../jobs/runtime.ts";
import { complete } from "../llm/gateway.ts";
import { loadRouting, selectChain } from "../llm/routing.ts";
import * as messages from "../messages/service.ts";
import { getSoulContext } from "../soul/service.ts";
import { AlwaysOnEvents } from "./events.ts";

export const AGENT_WAKE_JOB = "agent.wake";
const BUSY = ["agent.reply", "agent.task", AGENT_WAKE_JOB];

const PATH = /^[a-z0-9][a-z0-9_-]{0,40}(\/[a-z0-9][a-z0-9_-]{0,40}){0,3}$/;

export function memoryPath(path: string): string {
  const normalized = path.trim().replace(/\\/g, "/").replace(/^\/+/, "");
  if (!PATH.test(normalized)) throw badRequest("memory_bad_path", "Usá una ruta corta, por ejemplo notas/decisiones.");
  return normalized;
}

const STALL = /usé \d+ herramientas|no alcancé a dejar la conclusión|no pude dejar una respuesta escrita|enseguida|en un rato|te (lo )?comparto|en un momento te comparto|ya vuelvo|manos a la obra|seguimos en contacto|seguimos coordinados|avanzamos con el desarrollo/i;
const PAUSE_QUIET = "150 seconds";
const SENTINEL_CAP = 3;

/** Un mensaje que promete seguir o admite que no cerró. */
export function isStall(text: string): boolean {
  return STALL.test(text);
}

/** Sin session.deliver, un cierre vacío no entra a la sala. */
export function inferOutcome(text: string): "message" | "silent" {
  // El modelo a veces escribe «session.deliver silent» en vez de llamar la herramienta.
  if (/session\.deliver\W+(?:outcome\W+)?silent\b/i.test(text)) return "silent";
  const trimmed = stripToolEcho(text);
  if (!trimmed || /^(listo\.?|ok\.?|nada\.?)$/i.test(trimmed)) return "silent";
  return "message";
}

const WAKE_CONTEXT = [
  "Esta es una sesión always-on. Estabas inactivo: un evento o un temporizador te despertó.",
  "Leé la memoria de la sala si el evento lo pide, hacé sólo este trabajo y cerrá con session.deliver.",
  "message: la sala tiene que leer algo. silent: no hay nada nuevo. confirm: hace falta un sí de una persona antes de seguir.",
  "No dejes un proceso abierto. Si hay que retomar más tarde, armá un temporizador con timer.arm."
].join("\n");

export const inboxInput = z.object({
  summary: z.string().trim().min(1).max(500),
  detail: z.string().max(4000).optional(),
  source: z.enum(["webhook", "manual", "message", "schedule"]).default("manual"),
  idempotencyKey: z.string().trim().min(1).max(200),
  notBefore: z.string().datetime().optional()
});

export const timerInput = z.object({
  name: z.string().trim().min(1).max(120),
  instruction: z.string().trim().min(1).max(4000),
  fireAt: z.string().datetime(),
  idempotencyKey: z.string().trim().min(1).max(200)
});

interface InboxRow {
  id: string;
  org_id: string;
  room_id: string;
  agent_id: string;
  source: string;
  summary: string;
  detail: string;
  status: string;
  job_id: string | null;
  not_before: Date;
  created_at: Date;
}

interface TimerRow {
  id: string;
  name: string;
  instruction: string;
  fire_at: Date;
  status: string;
  agent_id: string;
  room_id: string;
  org_id: string;
  created_by_type: "human" | "agent";
  created_by_id: string;
}

function editor(actor: Actor, role: string) {
  if (actor.principal.type !== "human" || (role !== "owner" && role !== "editor")) {
    throw forbidden("Sólo quienes editan la sala pueden despertar agentes.");
  }
}

async function agentInRoom(q: Queryable, orgId: string, roomId: string, agentId: string) {
  if (!isUuid(agentId)) throw notFound("No encontramos a ese agente.");
  const [row] = await q.query(
    `SELECT 1 FROM room_membership m JOIN agent a ON a.id = m.principal_id AND a.org_id = $3
      WHERE m.room_id = $1 AND m.principal_type = 'agent' AND m.principal_id = $2 AND a.archived_at IS NULL`,
    [roomId, agentId, orgId]
  );
  if (!row) throw badRequest("invalid_agent", "Ese agente no trabaja en esta sala.");
}

export async function remember(q: Queryable, actor: Actor, roomId: string, agentId: string, path: string, content: string) {
  const safe = memoryPath(path);
  await q.query(
    `INSERT INTO agent_memory (org_id, room_id, agent_id, path, content)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (agent_id, room_id, path) DO UPDATE SET content = EXCLUDED.content, updated_at = now()`,
    [actor.orgId, roomId, agentId, safe, content]
  );
  return { path: safe, bytes: content.length };
}

export async function peekMemory(q: Queryable, roomId: string, agentId: string, path: string): Promise<string | null> {
  const safe = memoryPath(path);
  const [row] = await q.query<{ content: string }>(
    "SELECT content FROM agent_memory WHERE agent_id = $1 AND room_id = $2 AND path = $3",
    [agentId, roomId, safe]
  );
  return row?.content ?? null;
}

export async function forgetMemory(q: Queryable, roomId: string, agentId: string, path: string) {
  const safe = memoryPath(path);
  await q.query("DELETE FROM agent_memory WHERE agent_id = $1 AND room_id = $2 AND path = $3", [agentId, roomId, safe]);
}

export async function recall(q: Queryable, roomId: string, agentId: string, path: string) {
  const safe = memoryPath(path);
  const [row] = await q.query<{ path: string; content: string }>(
    "SELECT path, content FROM agent_memory WHERE agent_id = $1 AND room_id = $2 AND path = $3",
    [agentId, roomId, safe]
  );
  if (!row) throw notFound("No hay una nota con esa ruta.");
  return row;
}

export async function listMemory(q: Queryable, roomId: string, agentId: string) {
  return q.query<{ path: string; updated_at: Date }>(
    "SELECT path, updated_at FROM agent_memory WHERE agent_id = $1 AND room_id = $2 ORDER BY path",
    [agentId, roomId]
  );
}

export async function armTimer(
  q: Queryable, actor: Actor, roomId: string, agentId: string,
  input: { name: string; instruction: string; fireAt: Date; idempotencyKey: string }
) {
  await agentInRoom(q, actor.orgId, roomId, agentId);
  const [row] = await q.query<TimerRow>(
    `INSERT INTO agent_timer (id, org_id, room_id, agent_id, name, instruction, fire_at, idempotency_key, created_by_type, created_by_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     ON CONFLICT (org_id, idempotency_key) DO NOTHING
     RETURNING *`,
    [newId(), actor.orgId, roomId, agentId, input.name, input.instruction, input.fireAt, input.idempotencyKey, actor.principal.type, actor.principal.id]
  );
  if (row) return { id: row.id, created: true, fireAt: new Date(row.fire_at).toISOString() };
  const [existing] = await q.query<TimerRow>("SELECT * FROM agent_timer WHERE org_id = $1 AND idempotency_key = $2", [actor.orgId, input.idempotencyKey]);
  return { id: existing!.id, created: false, fireAt: new Date(existing!.fire_at).toISOString() };
}

export async function enqueueInbox(
  q: Queryable, actor: Actor, roomId: string, agentId: string,
  input: { source: string; summary: string; detail?: string; idempotencyKey: string; notBefore?: Date }
) {
  await agentInRoom(q, actor.orgId, roomId, agentId);
  const [row] = await q.query<InboxRow>(
    `INSERT INTO agent_inbox (id, org_id, room_id, agent_id, source, summary, detail, idempotency_key, not_before, created_by_type, created_by_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, coalesce($9::timestamptz, now()), $10, $11)
     ON CONFLICT (org_id, idempotency_key) DO NOTHING
     RETURNING *`,
    [newId(), actor.orgId, roomId, agentId, input.source, input.summary, input.detail ?? "", input.idempotencyKey,
      input.notBefore ?? null, actor.principal.type, actor.principal.id]
  );
  const saved = row ?? (await q.query<InboxRow>("SELECT * FROM agent_inbox WHERE org_id = $1 AND idempotency_key = $2", [actor.orgId, input.idempotencyKey]))[0]!;
  if (row) {
    await emit(q, { orgId: actor.orgId, roomId, type: AlwaysOnEvents.queued, payload: { inboxId: saved.id, agentId, summary: input.summary }, actor: actor.principal });
  }
  return { id: saved.id, created: Boolean(row), status: saved.status };
}

export async function recordDelivery(q: Queryable, actor: Actor, roomId: string, jobId: string, outcome: "message" | "silent" | "confirm", body: string) {
  await q.query(
    `INSERT INTO agent_outbox (id, org_id, room_id, agent_id, job_id, outcome, body)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (job_id) DO UPDATE SET outcome = EXCLUDED.outcome, body = EXCLUDED.body`,
    [newId(), actor.orgId, roomId, actor.principal.id, jobId, outcome, body]
  );
  return { outcome };
}

async function fireTimers(db: Db, now: Date): Promise<number> {
  const due = await db.query<TimerRow>(
    "SELECT * FROM agent_timer WHERE status = 'armed' AND fire_at <= $1 ORDER BY fire_at LIMIT 50",
    [now]
  );
  let fired = 0;
  for (const timer of due) {
    const actor: Actor = { orgId: timer.org_id, principal: { type: timer.created_by_type, id: timer.created_by_id } };
    await db.tx(async (q) => {
      const [locked] = await q.query<{ id: string }>(
        "SELECT id FROM agent_timer WHERE id = $1 AND status = 'armed' FOR UPDATE",
        [timer.id]
      );
      if (!locked) return;
      const inbox = await enqueueInbox(q, actor, timer.room_id, timer.agent_id, {
        source: "timer",
        summary: timer.name,
        detail: timer.instruction,
        idempotencyKey: `timer:${timer.id}`
      });
      await q.query("UPDATE agent_timer SET status = 'fired', inbox_id = $2 WHERE id = $1", [timer.id, inbox.id]);
      fired += 1;
    });
  }
  return fired;
}

async function claimInbox(runtime: Runtime, now: Date): Promise<number> {
  const due = await runtime.db.query<InboxRow>(
    `SELECT * FROM agent_inbox
      WHERE status = 'pending' AND not_before <= $1
        AND NOT EXISTS (
          SELECT 1 FROM room r WHERE r.id = agent_inbox.room_id AND r.always_on_paused = true
        )
        AND NOT EXISTS (
          SELECT 1 FROM job
           WHERE job.room_id = agent_inbox.room_id AND job.agent_id = agent_inbox.agent_id
             AND job.kind = ANY($2::text[]) AND job.status IN ('queued', 'running')
        )
      ORDER BY created_at
      LIMIT 20`,
    [now, BUSY]
  );
  const seen = new Set<string>();
  let claimed = 0;
  for (const item of due) {
    const key = `${item.room_id}:${item.agent_id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    await runtime.db.tx(async (q) => {
      const [locked] = await q.query<InboxRow>(
        "SELECT * FROM agent_inbox WHERE id = $1 AND status = 'pending' FOR UPDATE",
        [item.id]
      );
      if (!locked) return;
      const [busy] = await q.query(
        `SELECT 1 FROM job WHERE room_id = $1 AND agent_id = $2 AND kind = ANY($3::text[]) AND status IN ('queued', 'running')`,
        [locked.room_id, locked.agent_id, BUSY]
      );
      if (busy) return;
      const enqueued = await runtime.queue.enqueueTx(q, {
        orgId: locked.org_id,
        roomId: locked.room_id,
        agentId: locked.agent_id,
        kind: AGENT_WAKE_JOB,
        idempotencyKey: `inbox:${locked.id}`,
        payload: { inboxId: locked.id, instruction: [locked.summary, locked.detail].filter(Boolean).join("\n\n") },
        createdBy: { type: "agent", id: locked.agent_id }
      });
      await q.query("UPDATE agent_inbox SET status = 'claimed', job_id = $2, updated_at = now() WHERE id = $1", [locked.id, enqueued.job.id]);
      claimed += 1;
    });
    runtime.queue.wake();
  }
  return claimed;
}

interface StallRow {
  id: string;
  org_id: string;
  room_id: string;
  agent_id: string;
  text: string;
  created_at: Date;
}

/** Si una respuesta se cortó y no hay un despertar próximo, la vuelve a encolar. */
export async function rescueStalls(runtime: Runtime, now = new Date()): Promise<number> {
  const latest = await runtime.db.query<StallRow>(
    `SELECT DISTINCT ON (m.room_id, m.author_id)
        m.id, r.org_id, m.room_id, m.author_id AS agent_id, m.text, m.created_at
       FROM message m
       JOIN room r ON r.id = m.room_id AND r.archived_at IS NULL
      WHERE m.author_type = 'agent'
        AND m.created_at <= $1::timestamptz - interval '45 seconds'
        AND m.created_at >= $1::timestamptz - interval '6 hours'
      ORDER BY m.room_id, m.author_id, m.created_at DESC`,
    [now]
  );
  let rescued = 0;
  for (const stall of latest) {
    if (!isStall(stall.text)) continue;
    const actor: Actor = { orgId: stall.org_id, principal: { type: "agent", id: stall.agent_id } };
    const soon = new Date(now.getTime() + 2 * 60_000);
    const [blocked] = await runtime.db.query(
      `SELECT 1 FROM job
        WHERE room_id = $1 AND agent_id = $2 AND kind = ANY($3::text[]) AND status IN ('queued', 'running', 'waiting')
       UNION ALL
       SELECT 1 FROM agent_inbox
        WHERE room_id = $1 AND agent_id = $2 AND status = 'pending'
       UNION ALL
       SELECT 1 FROM agent_timer
        WHERE room_id = $1 AND agent_id = $2 AND status = 'armed' AND fire_at <= $4
       UNION ALL
       SELECT 1 FROM message
        WHERE room_id = $1 AND author_type = 'human' AND created_at > $5`,
      [stall.room_id, stall.agent_id, BUSY, soon, stall.created_at]
    );
    if (blocked) continue;
    const [prior] = await runtime.db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM agent_inbox
        WHERE room_id = $1 AND agent_id = $2 AND source = 'schedule' AND summary = 'Centinela'
          AND created_at >= $3::timestamptz - interval '2 hours'`,
      [stall.room_id, stall.agent_id, now]
    );
    if ((prior?.n ?? 0) >= SENTINEL_CAP) continue;
    const [ask] = await runtime.db.query<{ text: string }>(
      `SELECT text FROM message
        WHERE room_id = $1 AND author_type = 'human' AND created_at <= $2
        ORDER BY created_at DESC LIMIT 1`,
      [stall.room_id, stall.created_at]
    );
    const detail = [
      `[centinela ${Number(prior?.n ?? 0) + 1}]`,
      "Tu mensaje anterior se cortó antes de cerrar el trabajo. Retomalo ahora y dejá una conclusión.",
      ask?.text ? `Pedido: ${ask.text.slice(0, 1500)}` : "",
      "Si ya está hecho, cerrá con session.deliver silent. Si falta un paso, hacelo. No cites las reglas internas."
    ].filter(Boolean).join("\n");
    const saved = await enqueueInbox(runtime.db, actor, stall.room_id, stall.agent_id, {
      source: "schedule",
      summary: "Centinela",
      detail: detail.slice(0, 4000),
      idempotencyKey: `sentinel:${stall.id}`
    });
    if (saved.created) rescued += 1;
  }
  return rescued;
}

const FRONT = /frontend|interfaz|pantalla|a2ui|tarjeta|\bui\b|css/;
const BACK = /backend|api|servidor|opacador|dispatcher|pii|persistenc|endpoint|auditor/;

/** Reparte líneas de un plan entre quien construye backend y quien construye interfaz. */
export function splitBuildTasks(text: string): { backend: string[]; frontend: string[] } {
  const backend: string[] = [];
  const frontend: string[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\*\*/g, "").trim();
    if (!/^(tarea:|\d+[\.\)])/i.test(line)) continue;
    const folded = line.toLowerCase();
    const front = FRONT.test(folded);
    const back = BACK.test(folded);
    if (front && !back) frontend.push(line);
    else if (back && !front) backend.push(line);
    // Una tarea que no es de interfaz ni de servidor se queda con quien la escribió.
    // Repartirla a los dos hacía que un relevamiento se contara como construcción.
  }
  return { backend, frontend };
}

/** Si hay un plan de construcción y nadie lo está escribiendo, despierta a backend y frontend. */
export async function handOffBuild(runtime: Runtime, now = new Date()): Promise<number> {
  const rooms = await runtime.db.query<{ org_id: string; room_id: string }>(
    `SELECT DISTINCT r.org_id, m.room_id
       FROM message m
       JOIN room r ON r.id = m.room_id AND r.archived_at IS NULL
      WHERE m.author_type = 'agent'
        AND m.created_at <= $1::timestamptz - interval '45 seconds'
        AND m.created_at >= $1::timestamptz - interval '2 hours'`,
    [now]
  );
  let handed = 0;
  for (const room of rooms) {
    const recent = await runtime.db.query<{ id: string; text: string; slug: string; created_at: Date }>(
      `SELECT m.id, m.text, a.slug, m.created_at
         FROM message m JOIN agent a ON a.id = m.author_id
        WHERE m.room_id = $1 AND m.author_type = 'agent'
          AND m.created_at >= $2::timestamptz - interval '2 hours'
        ORDER BY m.created_at DESC LIMIT 8`,
      [room.room_id, now]
    );
    if (!recent.length) continue;
    const plan = recent.map((row) => row.text).join("\n");
    if (/@(fullstack|frontend|fede|lu)\b/i.test(plan)) continue;
    const tasks = splitBuildTasks(plan);
    if (!tasks.backend.length && !tasks.frontend.length) continue;
    const builders = await runtime.db.query<{ id: string; slug: string }>(
      `SELECT a.id, a.slug FROM room_membership mb
         JOIN agent a ON a.id = mb.principal_id AND a.archived_at IS NULL
        WHERE mb.room_id = $1 AND mb.principal_type = 'agent' AND mb.role = 'agent'
          AND a.slug IN ('fullstack', 'frontend')`,
      [room.room_id]
    );
    const latest = recent[0]!;
    for (const builder of builders) {
      const lines = builder.slug === "frontend" ? tasks.frontend : tasks.backend;
      if (!lines.length) continue;
      const [busy] = await runtime.db.query(
        `SELECT 1 FROM job WHERE room_id = $1 AND agent_id = $2 AND kind = ANY($3::text[]) AND status IN ('queued', 'running', 'waiting')
         UNION ALL SELECT 1 FROM message WHERE room_id = $1 AND author_id = $2 AND created_at >= $4::timestamptz - interval '20 minutes'`,
        [room.room_id, builder.id, BUSY, now]
      );
      if (busy) continue;
      const [prior] = await runtime.db.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM agent_inbox
          WHERE room_id = $1 AND agent_id = $2 AND summary = 'Construir' AND created_at >= $3::timestamptz - interval '2 hours'`,
        [room.room_id, builder.id, now]
      );
      if ((prior?.n ?? 0) >= SENTINEL_CAP) continue;
      const actor: Actor = { orgId: room.org_id, principal: { type: "agent", id: builder.id } };
      const saved = await enqueueInbox(runtime.db, actor, room.room_id, builder.id, {
        source: "schedule",
        summary: "Construir",
        detail: [
          "Te toca construir este paso. No redescribas el plan.",
          ...lines.slice(0, 8),
          "Si GitHub está conectado, hacé la rama, el commit y el pull request. Si no, dejá el code_change en la mesa. No menciones a quien coordinó salvo que estés bloqueado."
        ].join("\n").slice(0, 4000),
        idempotencyKey: `build:${latest.id}:${builder.id}`
      });
      if (saved.created) handed += 1;
    }
  }
  return handed;
}

const TASK_LINE = /^(?:tarea|avance)\s*:/i;
const DONE_PLAN = /(?:^|\s)(?:listo|hecho)(?:\s|$)/i;
const BUILDER_SLUGS = new Set(["fullstack", "frontend", "qa"]);

const GENERIC = new Set(["agora", "backend", "frontend", "cambio", "codigo", "implementar", "implementado", "implemente", "pruebas", "automatizadas", "servidor", "mesa", "tarea", "avance", "junto", "respectivas", "completa", "integracion"]);

function topicalWords(text: string): string[] {
  return text.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").split(/[^a-z0-9]+/).filter((word) => word.length > 5 && !GENERIC.has(word));
}

function reportStatus(text: string): "bloqueado" | "listo" | "en curso" | null {
  const folded = text.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  if (/bloquead|no pude|no llegue/.test(folded)) return "bloqueado";
  if (/implement|quedo|listo|registre|verificad|dejo el|deje el/.test(folded)) return "listo";
  if (/en curso|sigo con|estoy/.test(folded)) return "en curso";
  return null;
}

const MINUTE_LABEL = /(?:^|\s)(?:tarea|avance|acci[oó]n|decisi[oó]n|acuerdo)\s*:\s*/i;

/** Saca minutas citadas para que un avance no vuelva a publicar Tarea:/Avance: adentro. */
function statusNote(text: string): string {
  return text
    .replace(new RegExp(MINUTE_LABEL.source, "gi"), " ")
    .replace(/\s+[-—–]\s+(?:pendiente|en curso|en revision|listo|hecho|bloqueado|bloqueada)\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[a-z0-9.-]+\s+[-—–]\s+/i, "")
    .slice(0, 160);
}

function taskBody(line: string): string {
  return line.replace(/^tarea\s*:\s*/i, "").replace(/\s+[-—–]\s+(pendiente|en curso|listo|hecho|bloqueado|bloqueada)\b.*$/i, "").trim();
}

function lineStatus(line: string): ReturnType<typeof reportStatus> {
  const hit = line.match(/\s+[-—–]\s+(pendiente|en curso|listo|hecho|bloqueado|bloqueada)\b/i);
  return hit ? reportStatus(hit[1]!) : null;
}

/** Cruza cada tarea del plan con un reporte del chat y devuelve las líneas que hay que publicar. */
export function planUpdates(taskLines: string[], reports: { slug: string; text: string }[]): string[] {
  const updates: string[] = [];
  const seen = new Set<string>();
  for (const line of taskLines) {
    if (!/^tarea\s*:/i.test(line.trim())) continue;
    const body = taskBody(line);
    const key = topicalWords(body).join(" ");
    if (!body || seen.has(key)) continue;
    const words = topicalWords(body);
    const report = reports.find((item) => {
      const note = statusNote(item.text);
      const shared = words.filter((word) => topicalWords(note).includes(word));
      return shared.length >= 2;
    });
    const status = report ? reportStatus(report.text) : null;
    if (!report || !status) continue;
    const already = taskLines.some((item) => /^tarea\s*:/i.test(item.trim()) && taskBody(item) === body && lineStatus(item) === status);
    if (already) continue;
    seen.add(key);
    const note = statusNote(report.text);
    updates.push(`Tarea: ${body} — ${status}`);
    if (note && !MINUTE_LABEL.test(note)) updates.push(`Avance: ${report.slug} — ${note}`);
  }
  return updates;
}

/** Un sí corto para arrancar. Un pedido largo no cuenta: eso todavía se está definiendo. */
export function agreesToWork(text: string): boolean {
  const folded = text.trim().toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  if (!folded || folded.length > 160) return false;
  return /^(?:ok[,.\s]+)?(?:hagamoslo|dale|arranquemos|adelante|de una|hacelo|haganlo)\b/.test(folded);
}

/** El plan sigue abierto si hay tareas y ninguna vuelta las marcó todas como listas. */
export function planNeedsWatch(lines: string[]): boolean {
  const tasks = lines.map((line) => line.trim()).filter((line) => TASK_LINE.test(line));
  return tasks.some((line) => /^tarea\s*:/i.test(line)) && !tasks.every((line) => DONE_PLAN.test(line));
}

/** Quien coordinó el plan vuelve a leer el chat, pedir lo que falta y anotar el avance en la mesa. */
export async function watchCoordination(runtime: Runtime, now = new Date()): Promise<number> {
  // Salas con agentes activos en las últimas 2 horas, y también las que tienen tareas abiertas
  // a cargo de un agente aunque los agentes lleven rato callados: si no, el trabajo queda abandonado.
  // Para no despertar salas olvidadas, eso último exige un mensaje de una persona en las últimas 24 horas.
  const rooms = await runtime.db.query<{ org_id: string; room_id: string }>(
    `SELECT DISTINCT r.org_id, m.room_id
       FROM message m
       JOIN room r ON r.id = m.room_id AND r.archived_at IS NULL
      WHERE m.author_type = 'agent'
        AND m.created_at <= $1::timestamptz - interval '2 minutes'
        AND m.created_at >= $1::timestamptz - interval '2 hours'
     UNION
     SELECT DISTINCT r.org_id, t.room_id
       FROM desk_task t
       JOIN desk_project p ON p.id = t.project_id AND p.status = 'activo'
       JOIN room r ON r.id = t.room_id AND r.archived_at IS NULL
      WHERE t.status IN ('pendiente', 'en curso', 'en revision')
        AND (t.owner_type = 'agent' OR (t.owner_type IS NULL AND p.coordinator_type = 'agent'))
        AND EXISTS (
          SELECT 1 FROM message h
           WHERE h.room_id = t.room_id AND h.author_type = 'human'
             AND h.created_at >= $1::timestamptz - interval '24 hours'
        )
        AND NOT EXISTS (
          SELECT 1 FROM message a
           WHERE a.room_id = t.room_id AND a.author_type = 'agent'
             AND a.created_at > $1::timestamptz - interval '2 minutes'
        )`,
    [now]
  );
  let watched = 0;
  const bucket = Math.floor(now.getTime() / 150_000);
  for (const room of rooms) {
    const recent = await runtime.db.query<{ id: string; text: string; slug: string; agent_id: string; created_at: Date }>(
      `SELECT m.id, m.text, a.slug, a.id AS agent_id, m.created_at
         FROM message m JOIN agent a ON a.id = m.author_id
        WHERE m.room_id = $1 AND m.author_type = 'agent'
          AND m.created_at >= $2::timestamptz - interval '2 hours'
        ORDER BY m.created_at DESC LIMIT 12`,
      [room.room_id, now]
    );
    const owned = await agentWakes(runtime.db, room.room_id);
    if (owned.length) {
      for (const wake of owned) {
        const [busy] = await runtime.db.query(
          `SELECT 1 FROM job WHERE room_id = $1 AND agent_id = $2 AND kind = ANY($3::text[]) AND status IN ('queued', 'running', 'waiting')`,
          [room.room_id, wake.agentId, BUSY]
        );
        if (busy) continue;
        const [prior] = await runtime.db.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM agent_inbox
            WHERE room_id = $1 AND agent_id = $2 AND summary = 'Tu tarea' AND created_at >= $3::timestamptz - interval '2 hours'`,
          [room.room_id, wake.agentId, now]
        );
        if ((prior?.n ?? 0) >= 6) continue;
        const [stalled] = await runtime.db.query<{ id: string }>(
          `SELECT m.id FROM message m
            WHERE m.room_id = $1 AND m.author_type = 'agent' AND m.author_id = $2
              AND m.created_at >= $3::timestamptz - interval '30 minutes'
              AND NOT EXISTS (
                SELECT 1 FROM desk_task t
                 WHERE t.room_id = $1 AND t.updated_at > m.created_at
              )
            ORDER BY m.created_at DESC LIMIT 1`,
          [room.room_id, wake.agentId, now]
        );
        if (stalled) continue;
        const actor: Actor = { orgId: room.org_id, principal: { type: "agent", id: wake.agentId } };
        const saved = await enqueueInbox(runtime.db, actor, room.room_id, wake.agentId, {
          source: "schedule",
          summary: "Tu tarea",
          detail: `Tu tarea activa es «${wake.title}». Actuá directo sin pedir confirmación al usuario. Si ya leíste el código en una vuelta previa, NO vuelvas a releer: pasá directo a github.create_branch + github.commit_files + github.open_pr. Seguí solo esa hasta dejarla en verde o bloqueada. No tomes una tarea de otra skill ni marques listo sin evidencia. Si te falta una herramienta o credencial, no pidas permiso al usuario ni repitas el análisis: delegá automáticamente esa parte al especialista que sí la tenga (por ejemplo DevOps para servidor/SSH/Docker/GitHub) con desk.add_task o desk.update_task. Si hace falta otra skill, escribí «Parte:» con esa parte concreta y, después de una barra, «${wake.title}». No escribas «lo que falta».`,
          idempotencyKey: `desk:${wake.agentId}:${bucket}`
        });
        if (saved.created) watched += 1;
      }
      continue;
    }
    const [deskRow] = await runtime.db.query("SELECT 1 FROM desk_task WHERE room_id = $1 LIMIT 1", [room.room_id]);
    if (deskRow) continue;
    const lines = recent.flatMap((row) => row.text.split("\n"));
    if (!planNeedsWatch(lines)) continue;
    const [plan] = await runtime.db.query<{ id: string; text: string; slug: string; agent_id: string; created_at: Date }>(
      `SELECT m.id, m.text, a.slug, a.id AS agent_id, m.created_at
         FROM message m JOIN agent a ON a.id = m.author_id
        WHERE m.room_id = $1 AND m.author_type = 'agent'
          AND m.created_at >= $2::timestamptz - interval '2 hours'
          AND a.slug <> ALL($3::text[])
          AND position('Tarea:' in m.text) > 0
        ORDER BY m.created_at DESC LIMIT 1`,
      [room.room_id, now, [...BUILDER_SLUGS]]
    );
    const coordinator = plan ?? recent.find((row) => !BUILDER_SLUGS.has(row.slug) && /^tarea\s*:/im.test(row.text));
    if (!coordinator) continue;
    const sincePlan = now.getTime() - new Date(coordinator.created_at).getTime();
    const registered = recent.some((row) => row.agent_id === coordinator.agent_id
      && /avance\s*:|tarea\s*:.*[-—–]\s*(en curso|listo|hecho|bloqueado)/i.test(row.text)
      && now.getTime() - new Date(row.created_at).getTime() < 4 * 60_000);
    if (sincePlan < 2 * 60_000 || registered) continue;
    const [busy] = await runtime.db.query(
      `SELECT 1 FROM job WHERE room_id = $1 AND agent_id = $2 AND kind = ANY($3::text[]) AND status IN ('queued', 'running', 'waiting')`,
      [room.room_id, coordinator.agent_id, BUSY]
    );
    if (busy) continue;
    const [prior] = await runtime.db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM agent_inbox
        WHERE room_id = $1 AND agent_id = $2 AND summary = 'Control de avance' AND created_at >= $3::timestamptz - interval '2 hours'`,
      [room.room_id, coordinator.agent_id, now]
    );
    if ((prior?.n ?? 0) >= 6) continue;
    const reports = recent.filter((row) => row.agent_id !== coordinator.agent_id && reportStatus(row.text)).slice(0, 6);
    const updates = planUpdates(lines.filter((line) => /^tarea\s*:/i.test(line.trim())), reports);
    const actor: Actor = { orgId: room.org_id, principal: { type: "agent", id: coordinator.agent_id } };
    const saved = await enqueueInbox(runtime.db, actor, room.room_id, coordinator.agent_id, {
      source: "schedule",
      summary: "Control de avance",
      detail: [
        "Coordinás este plan. No redescribas el diseño.",
        updates.length
          ? `Publicá estas líneas tal cual, una por renglón. La mesa se queda con el último estado:\n${updates.join("\n")}`
          : "Nadie reportó un avance que coincida con una tarea. Mencioná a quien la tiene y pedile el estado.",
        updates.length ? "Si hay una tarea en listo, mencioná a @qa para que la revise." : "Cuando respondan, registrá «Tarea: … — en curso» o «— listo» y «Avance: …».",
        "Dejá un timer.arm para el próximo control. No des el trabajo por terminado hasta que cada tarea tenga estado."
      ].join("\n").slice(0, 4000),
      idempotencyKey: `coord:${coordinator.id}:${bucket}`
    });
    if (saved.created) watched += 1;
  }
  return watched;
}

/**
 * Si la persona dio el sí y nadie dejó el plan en la mesa ni abrió un flujo,
 * despierta a quien venía armando el trabajo para que lo deje en orden.
 */
export async function watchAgreement(runtime: Runtime, now = new Date()): Promise<number> {
  const humans = await runtime.db.query<{ id: string; org_id: string; room_id: string; text: string; created_at: Date }>(
    `SELECT m.id, r.org_id, m.room_id, m.text, m.created_at
       FROM message m
       JOIN room r ON r.id = m.room_id AND r.archived_at IS NULL
      WHERE m.author_type = 'human'
        AND m.created_at <= $1::timestamptz - interval '90 seconds'
        AND m.created_at >= $1::timestamptz - interval '2 hours'
      ORDER BY m.created_at DESC`,
    [now]
  );
  const seen = new Set<string>();
  let watched = 0;
  for (const message of humans) {
    if (seen.has(message.room_id) || !agreesToWork(message.text)) continue;
    seen.add(message.room_id);
    const [ordered] = await runtime.db.query(
      `SELECT 1 FROM message
        WHERE room_id = $1 AND created_at >= $2 AND position('Tarea:' in text) > 0
       UNION ALL
       SELECT 1 FROM workflow_run
        WHERE room_id = $1 AND created_at >= $2 AND status IN ('running', 'waiting')`,
      [message.room_id, message.created_at]
    );
    if (ordered) continue;
    const [owner] = await runtime.db.query<{ id: string }>(
      `SELECT a.id FROM message m JOIN agent a ON a.id = m.author_id AND a.archived_at IS NULL
        WHERE m.room_id = $1 AND m.author_type = 'agent' AND m.created_at <= $2
        ORDER BY m.created_at DESC LIMIT 1`,
      [message.room_id, message.created_at]
    );
    if (!owner) continue;
    const [busy] = await runtime.db.query(
      `SELECT 1 FROM job WHERE room_id = $1 AND agent_id = $2 AND kind = ANY($3::text[]) AND status IN ('queued', 'running', 'waiting')
       UNION ALL SELECT 1 FROM agent_inbox WHERE room_id = $1 AND agent_id = $2 AND status = 'pending'`,
      [message.room_id, owner.id, BUSY]
    );
    if (busy) continue;
    const [prior] = await runtime.db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM agent_inbox
        WHERE room_id = $1 AND summary = 'Acuerdo sin plan' AND created_at >= $2::timestamptz - interval '2 hours'`,
      [message.room_id, now]
    );
    if ((prior?.n ?? 0) >= 3) continue;
    const actor: Actor = { orgId: message.org_id, principal: { type: "agent", id: owner.id } };
    const saved = await enqueueInbox(runtime.db, actor, message.room_id, owner.id, {
      source: "schedule",
      summary: "Acuerdo sin plan",
      detail: [
        `La persona confirmó el trabajo («${message.text.trim().slice(0, 180)}») y en la mesa no quedó ninguna línea «Tarea:» ni un flujo en curso.`,
        "Dejá ahora el plan, una tarea por renglón, con «Tarea: … — pendiente». El proyecto activo lee eso; un resumen no lo abre.",
        "Si el trabajo corresponde a un tablero o calendario de esta sala, actualizalo con la herramienta de la mesa. No vuelvas a pedir permiso para arrancar.",
        "No cites las reglas internas."
      ].join("\n").slice(0, 4000),
      idempotencyKey: `acuerdo:${message.id}`
    });
    if (saved.created) watched += 1;
  }
  return watched;
}

export interface PauseWake {
  name: string;
  instruction: string;
}

export interface PauseDecision {
  decision: "wake" | "ask" | "sleep";
  reason: string;
  wakes: PauseWake[];
}

const PAUSE_CRITERIA = [
  "Si un paso, un envío o una promesa no tiene un mensaje posterior que lo confirme, la decisión es ask. No des por hecho que «avanzo con el envío» ya lo hizo.",
  "En ask nombrá a quien prometió el paso. La instrucción es la pregunta: si ya está hecho, que cierre en silencio y no escriba en la sala.",
  "Usá wake solo cuando el paso falta y hay que hacerlo ya, no para preguntar.",
  "Despertá así si:",
  "1. Una persona preguntó o pidió algo y nadie contestó después.",
  "2. Hay una tarea pendiente y quien la tiene no dejó un avance.",
  "3. Hubo un sí para arrancar y no quedaron líneas «Tarea:» ni un flujo en curso.",
  "4. El último mensaje asigna un paso a un agente y ese agente no contestó.",
  "Dejá la sala dormida si:",
  "1. El último mensaje cierra el tema, o solo espera un sí de una persona (marca, publicar, gastar, merge).",
  "2. El resultado ya quedó escrito después de la promesa.",
  "3. No hay pregunta abierta, ni tarea abierta, ni promesa sin confirmar.",
  "4. Despertar sería repetir el diagnóstico o saludar.",
  "Como mucho dos agentes. La instrucción dice el paso, no un resumen del chat."
].join("\n");

function foldName(value: string): string {
  return value.trim().toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}

/** Lee la decisión del modelo. Si no se entiende, la sala sigue dormida. */
export function parsePauseDecision(text: string): PauseDecision {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return { decision: "sleep", reason: "sin decisión", wakes: [] };
  try {
    const raw = JSON.parse(text.slice(start, end + 1)) as { decision?: unknown; reason?: unknown; wakes?: unknown };
    const wakes = Array.isArray(raw.wakes)
      ? raw.wakes.flatMap((item) => {
        if (!item || typeof item !== "object") return [];
        const wake = item as { name?: unknown; instruction?: unknown };
        const name = String(wake.name ?? "").trim();
        const instruction = String(wake.instruction ?? "").trim();
        return name && instruction ? [{ name: name.slice(0, 80), instruction: instruction.slice(0, 700) }] : [];
      }).slice(0, 2)
      : [];
    const decision = raw.decision === "wake" && wakes.length ? "wake" : raw.decision === "ask" && wakes.length ? "ask" : "sleep";
    return {
      decision,
      reason: String(raw.reason ?? "").trim().slice(0, 400),
      wakes
    };
  } catch {
    return { decision: "sleep", reason: "respuesta ilegible", wakes: [] };
  }
}

/** Separa el texto que se repite del tramo nuevo. Sin tramo nuevo no hace falta llamar al modelo. */
export function pauseDelta(previous: string | undefined, sample: string): { unchanged: boolean; delta: string } {
  if (previous === undefined) return { unchanged: false, delta: sample };
  if (previous === sample) return { unchanged: true, delta: "" };
  const prevLines = previous.split("\n");
  const nextLines = sample.split("\n");
  let shared = 0;
  while (shared < prevLines.length && shared < nextLines.length && prevLines[shared] === nextLines[shared]) shared += 1;
  const delta = nextLines.slice(shared).join("\n");
  return { unchanged: delta.length === 0, delta };
}

const pauseSamples = new Map<string, string>();
const PAUSE_SPLIT = "\n---muestra---\n";

async function pauseParts(runtime: Runtime, orgId: string, roomId: string): Promise<{ stable: string; sample: string }> {
  const rows = await runtime.db.query<{ author_type: "human" | "agent"; author_id: string; text: string }>(
    "SELECT author_type, author_id, text FROM message WHERE room_id = $1 ORDER BY created_at DESC LIMIT 10",
    [roomId]
  );
  rows.reverse();
  const people = await findPeople(runtime.db, orgId, rows.map((row) => ({ type: row.author_type, id: row.author_id })));
  const chat = rows.map((row) => {
    const name = people.get(personKey({ type: row.author_type, id: row.author_id }))?.name ?? "Alguien";
    return `${name}: ${row.text.replace(/\s+/g, " ").trim().slice(0, 500)}`;
  }).join("\n");
  const agents = await runtime.db.query<{ name: string; slug: string; role: string }>(
    `SELECT a.name, a.slug, a.role FROM room_membership m
       JOIN agent a ON a.id = m.principal_id AND a.archived_at IS NULL
      WHERE m.room_id = $1 AND m.principal_type = 'agent' AND m.role = 'agent'
      ORDER BY a.name`,
    [roomId]
  );
  const pieces = await runtime.db.query<{ title: string; type: string; content: string }>(
    `SELECT a.title, a.type, left(coalesce(ar.content::text, ''), 700) AS content
       FROM artifact a
       LEFT JOIN artifact_revision ar ON ar.id = a.current_revision_id
      WHERE a.room_id = $1 AND a.archived_at IS NULL
      ORDER BY a.updated_at DESC LIMIT 3`,
    [roomId]
  );
  const soul = (await getSoulContext(runtime.db, { orgId, roomId })).slice(0, 1800);
  const pieceText = pieces.map((piece) => `- ${piece.title} (${piece.type}) ${piece.content}`).join("\n").slice(0, 1800);
  return {
    stable: [
      `Agentes de la sala: ${agents.map((agent) => `${agent.name} [${agent.slug}] ${agent.role}`).join("; ") || "ninguno"}`,
      soul ? `Soul:\n${soul}` : "Soul: vacío",
      pieceText ? `Proyecto y piezas:\n${pieceText}` : "Proyecto y piezas: vacío"
    ].join("\n\n"),
    sample: chat || "Sin mensajes."
  };
}

/** Prefiere conexiones cuya última prueba respondió. Si ninguna tiene prueba, deja la cadena como está. */
async function reachableRefs(runtime: Runtime, orgId: string, refs: string[]): Promise<string[]> {
  const rows = await runtime.db.query<{ id: string }>(
    `SELECT id FROM llm_provider WHERE org_id = $1 AND enabled AND coalesce(last_test->>'ok', '') = 'true'`,
    [orgId]
  );
  if (!rows.length) return refs;
  const healthy = new Set(rows.map((row) => row.id));
  const preferred = refs.filter((ref) => healthy.has(ref.split("/")[0] ?? ""));
  return preferred.length ? preferred : refs;
}

async function decidePause(runtime: Runtime, orgId: string, roomId: string, context: string): Promise<PauseDecision> {
  const routing = (await loadRouting(runtime.db, orgId)).config;
  const chain = selectChain(routing, {
    taskType: "general", configModelInherited: true, envDefault: runtime.env.defaultModel
  });
  const refs = await reachableRefs(runtime, orgId, chain.refs);
  const splitAt = context.indexOf(PAUSE_SPLIT);
  const stable = splitAt >= 0 ? context.slice(0, splitAt) : "";
  const delta = splitAt >= 0 ? context.slice(splitAt + PAUSE_SPLIT.length) : context;
  const result = await complete(runtime, {
    orgId, roomId, taskType: "general", refs, routing,
    request: {
      temperature: 0.1,
      maxTokens: 500,
      responseFormat: { type: "json" },
      system: `${PAUSE_CRITERIA}\n\n${stable}\n\nRespondé solo JSON: {"decision":"wake"|"ask"|"sleep","reason":"...","wakes":[{"name":"slug o nombre","instruction":"el paso"}]}`,
      messages: [{ role: "user", content: delta || "Sin mensajes nuevos." }]
    }
  });
  return parsePauseDecision(result.response.text);
}

/**
 * Ciento cincuenta segundos después del último mensaje, una sola vez por pausa, un modelo
 * lee solo lo que cambió desde la muestra anterior. Si no cambió, no lo llama.
 */
export async function watchPause(
  runtime: Runtime,
  now = new Date(),
  decide: (runtime: Runtime, orgId: string, roomId: string, context: string) => Promise<PauseDecision> = decidePause
): Promise<number> {
  const quiet = await runtime.db.query<{ id: string; org_id: string; room_id: string }>(
    `SELECT id, org_id, room_id FROM (
       SELECT DISTINCT ON (m.room_id) m.id, r.org_id, m.room_id, m.created_at
         FROM message m
         JOIN room r ON r.id = m.room_id AND r.archived_at IS NULL
        WHERE m.created_at >= $1::timestamptz - interval '6 hours'
        ORDER BY m.room_id, m.created_at DESC
     ) latest
     WHERE created_at <= $1::timestamptz - interval '${PAUSE_QUIET}'
       AND NOT EXISTS (
         SELECT 1 FROM agent_inbox i
          WHERE i.org_id = latest.org_id AND i.idempotency_key = 'pausa:' || latest.id::text
       )
     ORDER BY created_at
     LIMIT 2`,
    [now]
  );
  let watched = 0;
  for (const room of quiet) {
    const key = `pausa:${room.id}`;
    const [seen] = await runtime.db.query("SELECT 1 FROM agent_inbox WHERE org_id = $1 AND idempotency_key = $2", [room.org_id, key]);
    if (seen) continue;
    const [host] = await runtime.db.query<{ id: string }>(
      `SELECT a.id FROM room_membership m JOIN agent a ON a.id = m.principal_id AND a.archived_at IS NULL
        WHERE m.room_id = $1 AND m.principal_type = 'agent' LIMIT 1`,
      [room.room_id]
    );
    if (!host) continue;
    let decision: PauseDecision;
    try {
      const parts = await pauseParts(runtime, room.org_id, room.room_id);
      const diff = pauseDelta(pauseSamples.get(room.room_id), parts.sample);
      decision = diff.unchanged
        ? { decision: "sleep", reason: "sin cambios en la muestra", wakes: [] }
        : await decide(runtime, room.org_id, room.room_id, `${parts.stable}${PAUSE_SPLIT}${diff.delta}`);
      pauseSamples.set(room.room_id, parts.sample);
    } catch (error) {
      runtime.log.warn?.({ err: error, roomId: room.room_id }, "El centinela de pausa no pudo consultar al modelo");
      continue;
    }
    const marked = await runtime.db.query(
      `INSERT INTO agent_inbox (id, org_id, room_id, agent_id, source, summary, detail, idempotency_key, status, created_by_type, created_by_id)
       VALUES ($1, $2, $3, $4, 'schedule', 'Pausa revisada', $5, $6, 'done', 'agent', $4)
       ON CONFLICT (org_id, idempotency_key) DO NOTHING
       RETURNING id`,
      [newId(), room.org_id, room.room_id, host.id, `${decision.decision}\n${decision.reason}`.slice(0, 4000), key]
    );
    if (!marked.length) continue;
    watched += 1;
    if (decision.decision === "sleep") {
      await publishPulse(runtime.db, room.org_id, room.room_id);
      continue;
    }
    const staff = await runtime.db.query<{ id: string; name: string; slug: string }>(
      `SELECT a.id, a.name, a.slug FROM room_membership m
         JOIN agent a ON a.id = m.principal_id AND a.archived_at IS NULL
        WHERE m.room_id = $1 AND m.principal_type = 'agent'`,
      [room.room_id]
    );
    for (const wake of decision.wakes) {
      const wanted = foldName(wake.name);
      const agent = staff.find((item) => foldName(item.slug) === wanted || foldName(item.name) === wanted);
      if (!agent) continue;
      // Si el agente está ocupado, la bandeja espera: claimInbox no la toma hasta que termine.
      const actor: Actor = { orgId: room.org_id, principal: { type: "agent", id: agent.id } };
      const detail = decision.decision === "ask"
        ? [
          "Revisión privada del centinela. No la cuentes en la sala.",
          "Si el paso ya está hecho, cerrá con session.deliver silent.",
          "Si no está hecho y la persona ya lo pidió, hacelo ahora y dejá solo el resultado.",
          "Si falta un dato de la persona, session.deliver confirm con una sola pregunta.",
          wake.instruction
        ].join("\n")
        : [`Motivo: ${decision.reason}`, wake.instruction, "Hacé ese paso y dejá el resultado. Si falta una tarea en la mesa, escribila como «Tarea: …»."].join("\n");
      await enqueueInbox(runtime.db, actor, room.room_id, agent.id, {
        source: "schedule",
        summary: "Centinela de pausa",
        detail,
        idempotencyKey: `pausa:${room.id}:${agent.id}`
      });
    }
    await publishPulse(runtime.db, room.org_id, room.room_id);
  }
  return watched;
}

export type PulseState = "active" | "asking" | "recent" | "paused" | "idle";

/** Traduce colas, la última respuesta y la revisión de pausa al testigo de la sala. */
export function pulseState(input: {
  jobs: number;
  asking: number;
  decision: string;
  reviewedAt: number | null;
  lastMessageAt: number | null;
  lastAgentAt?: number | null;
  now?: number;
}): PulseState {
  const reviewed = input.reviewedAt ?? 0;
  const last = input.lastMessageAt ?? 0;
  const quiet = last <= reviewed + 2000;
  if (input.asking > 0 && input.jobs <= input.asking) return "asking";
  if (input.jobs > 0) return "active";
  if (quiet && input.decision === "wake") return "asking";
  if (quiet && reviewed) return "paused";
  const agentAt = input.lastAgentAt ?? 0;
  const now = input.now ?? 0;
  if (agentAt && now >= agentAt && now - agentAt < 20_000) return "recent";
  return "idle";
}

export async function roomPulse(q: Queryable, roomId: string): Promise<{ state: PulseState; at: string | null; agentAt: string | null; paused: boolean; autonomy: string }> {
  const [row] = await q.query<{ jobs: number; asking: number; decision: string | null; reviewed_at: Date | null; last_message_at: Date | null; last_agent_at: Date | null; always_on_paused: boolean; autonomy_level: string }>(
    `SELECT
       (SELECT count(*)::int FROM job WHERE room_id = $1 AND status IN ('queued', 'running', 'waiting')) AS jobs,
       (SELECT count(*)::int FROM agent_inbox WHERE room_id = $1 AND status IN ('pending', 'claimed') AND summary = 'Centinela de pausa') AS asking,
       (SELECT split_part(detail, chr(10), 1) FROM agent_inbox WHERE room_id = $1 AND summary = 'Pausa revisada' ORDER BY created_at DESC LIMIT 1) AS decision,
       (SELECT created_at FROM agent_inbox WHERE room_id = $1 AND summary = 'Pausa revisada' ORDER BY created_at DESC LIMIT 1) AS reviewed_at,
       (SELECT max(created_at) FROM message WHERE room_id = $1) AS last_message_at,
       (SELECT max(created_at) FROM message WHERE room_id = $1 AND author_type = 'agent') AS last_agent_at,
       (SELECT always_on_paused FROM room WHERE id = $1) AS always_on_paused,
       (SELECT autonomy_level FROM room WHERE id = $1) AS autonomy_level`,
    [roomId]
  );
  const reviewedAt = row?.reviewed_at ? new Date(row.reviewed_at).getTime() : null;
  const agentAt = row?.last_agent_at ? new Date(row.last_agent_at).getTime() : null;
  const paused = Boolean(row?.always_on_paused);
  const jobs = Number(row?.jobs ?? 0);
  const computed = pulseState({
    jobs,
    asking: Number(row?.asking ?? 0),
    decision: row?.decision ?? "",
    reviewedAt,
    lastMessageAt: row?.last_message_at ? new Date(row.last_message_at).getTime() : null,
    lastAgentAt: agentAt,
    now: Date.now()
  });
  return {
    state: paused && jobs === 0 ? "paused" : computed,
    at: reviewedAt ? new Date(reviewedAt).toISOString() : null,
    agentAt: agentAt ? new Date(agentAt).toISOString() : null,
    paused,
    autonomy: row?.autonomy_level ?? "autonomous"
  };
}

async function publishPulse(q: Queryable, orgId: string, roomId: string) {
  await emit(q, {
    orgId, roomId, type: "room.pulse", payload: await roomPulse(q, roomId), actor: { type: "system", id: null }
  });
}

/** Cada cuánto se repite un aviso de vigilancia o de proyecto. */
const WATCH_BUCKET_MS = 30 * 60_000;

/** Minutos sin actividad antes de considerar trabada una tarea en curso. Configurable. */
export function taskStaleMinutes(): number {
  const value = Number(process.env.ALWAYS_ON_TASK_STALE_MINUTES ?? 45);
  return Number.isFinite(value) && value >= 1 ? Math.min(value, 24 * 60) : 45;
}

interface WatchTaskRow {
  id: string;
  title: string;
  status: "en curso" | "bloqueado";
  room_id: string;
  project_id: string;
  project_title: string;
  owner_type: "human" | "agent" | null;
  owner_id: string | null;
  owner_name: string | null;
  coordinator_type: "human" | "agent";
  coordinator_id: string;
  org_id: string;
  block_reason: string | null;
  details: string | null;
  always_on_paused: boolean;
  autonomy_level: string;
}

/**
 * Tareas en curso o bloqueadas sin trabajo activo: sin job, sin bandeja pendiente, sin timer
 * y sin mensaje reciente. Despierta al responsable o avisa a la persona con el próximo paso.
 * Los bloqueos se agrupan por proyecto y se arman con el último bloque del detalle. Si el
 * detalle no dice nada, se despierta al responsable; la persona no recibe un aviso vacío.
 */
export async function watchTasks(runtime: Runtime, now = new Date()): Promise<number> {
  const minutes = taskStaleMinutes();
  const rows = await runtime.db.query<WatchTaskRow>(
    `SELECT t.id, t.title, t.status, t.room_id, t.project_id, p.title AS project_title,
            t.owner_type, t.owner_id, COALESCE(a.name, u.name) AS owner_name,
            p.coordinator_type, p.coordinator_id, r.org_id, t.block_reason, t.details,
            r.always_on_paused, r.autonomy_level
       FROM desk_task t
       JOIN desk_project p ON p.id = t.project_id AND p.status = 'activo'
       JOIN room r ON r.id = t.room_id AND r.archived_at IS NULL
       LEFT JOIN agent a ON t.owner_type = 'agent' AND a.id = t.owner_id
       LEFT JOIN app_user u ON t.owner_type = 'human' AND u.id = t.owner_id
      WHERE t.status IN ('en curso', 'bloqueado')
        AND (t.status = 'bloqueado' OR t.updated_at <= $1::timestamptz - make_interval(mins => $2))
      ORDER BY t.updated_at
      LIMIT 50`,
    [now, minutes]
  );
  const bucket = Math.floor(now.getTime() / WATCH_BUCKET_MS);
  let touched = 0;
  const grouped = new Map<string, { projectTitle: string; orgId: string; roomId: string; agentId: string | null; items: BlockedItem[] }>();
  for (const task of rows) {
    if (task.always_on_paused) continue;
    let owner = task.owner_type && task.owner_id
      ? { type: task.owner_type, id: task.owner_id } as { type: "human" | "agent"; id: string }
      : null;
    let ownerName = task.owner_name;

    if (task.status === "bloqueado") {
      const note = blockNote(task.details, task.title);
      if (!note && owner?.type === "agent") {
        // Si el responsable agotó los pedidos de «Próximo paso», la tarea pasa al aviso de una persona.
        const step = await wakeNextStep(runtime, task, owner as { type: "agent"; id: string }, bucket, now);
        if (step !== "capped") {
          if (step === "sent") touched += 1;
          continue;
        }
      }
      const group = grouped.get(task.project_id) ?? {
        projectTitle: task.project_title,
        orgId: task.org_id,
        roomId: task.room_id,
        agentId: null as string | null,
        items: [] as BlockedItem[]
      };
      if (!group.agentId) {
        group.agentId = owner?.type === "agent" ? owner.id : task.coordinator_type === "agent" ? task.coordinator_id : null;
      }
      group.items.push({
        title: task.title,
        block: note?.block ?? (task.block_reason?.trim() || "El detalle no dice cuál es el bloqueo."),
        next: note?.next ?? null,
        evidence: note?.evidence ?? null,
        detail: note?.detail ?? (task.block_reason?.trim() || "")
      });
      grouped.set(task.project_id, group);
      continue;
    }

    if (owner?.type === "agent") {
      const [active] = await runtime.db.query(
        `SELECT 1 FROM job WHERE room_id = $1 AND agent_id = $2 AND kind = ANY($3::text[]) AND status IN ('queued', 'running', 'waiting')
         UNION ALL SELECT 1 FROM agent_inbox WHERE room_id = $1 AND agent_id = $2 AND status = 'pending'
         UNION ALL SELECT 1 FROM agent_timer WHERE room_id = $1 AND agent_id = $2 AND status = 'armed' AND fire_at > $4
         UNION ALL SELECT 1 FROM message WHERE room_id = $1 AND author_id = $2 AND author_type = 'agent' AND created_at > $4`,
        [task.room_id, owner.id, BUSY, new Date(now.getTime() - 15 * 60_000)]
      );
      if (active) continue;

      const needed = toolsForTask(task.title);
      if (needed.length && !(await agentHasTools(runtime.db, task.org_id, task.room_id, owner.id, needed, runtime.env.defaultModel))) {
        const holder = await holderOfTools(runtime.db, task.org_id, task.room_id, owner.id, needed, runtime.env.defaultModel);
        if (holder && task.autonomy_level !== "supervised") {
          await editDeskTask(runtime.db, { orgId: task.org_id, principal: owner }, task.room_id, task.id, { owner: { type: "agent", id: holder.id } });
          owner = { type: "agent", id: holder.id };
          ownerName = holder.name;
        } else {
          await raiseAlert(runtime.db, {
            orgId: task.org_id, roomId: task.room_id, kind: "missing_means",
            taskId: task.id, projectId: task.project_id, agentId: owner.id, title: task.title,
            reason: `${ownerName ?? "El responsable"} no tiene ${needed.join(", ")} para seguir «${task.title}».`,
            needed: `Dale ${needed.join(", ")} a ${ownerName ?? "el responsable"} o reasigná la tarea a quien la tenga.`,
            means: `tool:${needed[0]}`,
            dedupeKey: `missing_means:${task.id}`
          });
          touched += 1;
          continue;
        }
      }

      const [prior] = await runtime.db.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM agent_inbox
          WHERE room_id = $1 AND agent_id = $2 AND summary = 'Vigilancia de tarea' AND created_at >= $3::timestamptz - interval '2 hours'`,
        [task.room_id, owner.id, now]
      );
      if ((prior?.n ?? 0) >= SENTINEL_CAP) {
        // El tope de despertares no deja la tarea muda: avisa a una persona para que la destrabe.
        await raiseAlert(runtime.db, {
          orgId: task.org_id, roomId: task.room_id, kind: "stuck",
          taskId: task.id, projectId: task.project_id, agentId: owner.id,
          title: `Tarea sin avance: ${task.title}`.slice(0, 220),
          reason: `«${task.title}» (${task.project_title}) llevaba ${minutes} minutos sin actividad y ya la desperté ${SENTINEL_CAP} veces en 2 horas.`,
          needed: `${ownerName ?? "El responsable"} no está avanzando. Revisá la tarea: Reintentar para que la retome, reasignala o partila en pasos más chicos.`,
          dedupeKey: `watch_cap:${task.id}`
        });
        touched += 1;
        continue;
      }
      const saved = await enqueueInbox(runtime.db, { orgId: task.org_id, principal: owner }, task.room_id, owner.id, {
        source: "schedule",
        summary: "Vigilancia de tarea",
        detail: [
          `La tarea «${task.title}» (${task.project_title}) sigue en curso y no tiene actividad reciente.`,
          "Próximo paso: revisá el estado real, hacé el paso concreto que falta y dejá el aviso en la sala. Si no podés, devolvela con lo que necesitás."
        ].join("\n").slice(0, 4000),
        idempotencyKey: `task-watch:${task.id}:${bucket}`
      });
      if (saved.created) touched += 1;
      continue;
    }

    await raiseAlert(runtime.db, {
      orgId: task.org_id, roomId: task.room_id, kind: "stuck",
      taskId: task.id, projectId: task.project_id,
      agentId: task.coordinator_type === "agent" ? task.coordinator_id : null,
      title: task.title,
      reason: `La tarea «${task.title}» está en curso sin responsable agente y sin actividad reciente.`,
      needed: ownerName
        ? `${ownerName}: confirmá el estado o asigná la tarea a un agente con las herramientas. Reintentar la devuelve al trabajo.`
        : "Asigná la tarea a un agente con las herramientas o hacela vos, y dejá el próximo paso escrito.",
      dedupeKey: `task-stale:${task.id}:${bucket}`
    });
    touched += 1;
  }

  for (const [projectId, group] of grouped) {
    const [open] = await runtime.db.query(
      `SELECT 1 FROM alert WHERE org_id = $1 AND project_id = $2 AND status = 'open'
          AND kind IN ('stuck', 'missing_means', 'denied')
          AND dedupe_key LIKE 'blocked:%'`,
      [group.orgId, projectId]
    );
    if (open) continue;
    const text = blockedAlertText(group.projectTitle, group.items);
    await raiseAlert(runtime.db, {
      orgId: group.orgId, roomId: group.roomId, kind: "stuck",
      projectId, agentId: group.agentId,
      title: text.title, reason: text.reason, needed: text.needed,
      dedupeKey: `blocked:${projectId}:${bucket}`
    });
    touched += 1;
  }

  // Una tarea que sale de bloqueado cierra sola el aviso del proyecto.
  await resolveUnblocked(runtime.db);
  return touched;
}

/** El detalle no dice el bloqueo ni el próximo paso: lo escribe el responsable. */
async function wakeNextStep(runtime: Runtime, task: WatchTaskRow, owner: { type: "agent"; id: string }, bucket: number, now: Date): Promise<"sent" | "duplicate" | "capped"> {
  const [prior] = await runtime.db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM agent_inbox
      WHERE room_id = $1 AND agent_id = $2 AND summary = 'Próximo paso' AND created_at >= $3::timestamptz - interval '2 hours'`,
    [task.room_id, owner.id, now]
  );
  if ((prior?.n ?? 0) >= SENTINEL_CAP) return "capped";
  const saved = await enqueueInbox(runtime.db, { orgId: task.org_id, principal: owner }, task.room_id, owner.id, {
    source: "schedule",
    summary: "Próximo paso",
    detail: [
      `La tarea «${task.title}» (${task.project_title}) está bloqueada y el detalle no dice cuál es el bloqueo ni el próximo paso.`,
      "Escribí ahora, con desk.update_task y note, el bloqueo concreto y el próximo paso real.",
      "Después reintentá o dejá la tarea en bloqueado con ese motivo escrito. La persona no recibe el aviso hasta que el detalle lo explique."
    ].join("\n").slice(0, 4000),
    idempotencyKey: `next-step:${task.id}:${bucket}`
  });
  return saved.created ? "sent" : "duplicate";
}

interface ProjectWatchRow {
  id: string;
  title: string;
  org_id: string;
  room_id: string;
  coordinator_type: "human" | "agent";
  coordinator_id: string;
  always_on_paused: boolean;
}

/**
 * Proyecto abierto con tareas sin cerrar y nadie trabajando: despierta al responsable con
 * qué falta, quién lo tiene y qué está bloqueado. Se repite por franja hasta cerrarlo todo.
 */
export async function watchProjects(runtime: Runtime, now = new Date()): Promise<number> {
  const projects = await runtime.db.query<ProjectWatchRow>(
    `SELECT p.id, p.title, r.org_id, p.room_id, p.coordinator_type, p.coordinator_id, r.always_on_paused
       FROM desk_project p
       JOIN room r ON r.id = p.room_id AND r.archived_at IS NULL
      WHERE p.status = 'activo'
        AND EXISTS (SELECT 1 FROM desk_task t WHERE t.project_id = p.id AND t.status <> 'listo')
      LIMIT 20`
  );
  const bucket = Math.floor(now.getTime() / WATCH_BUCKET_MS);
  let touched = 0;
  for (const project of projects) {
    if (project.always_on_paused) continue;
    const tasks = await runtime.db.query<{ title: string; status: string; owner_name: string | null; owner_id: string | null; owner_type: string | null }>(
      `SELECT t.title, t.status, COALESCE(a.name, u.name) AS owner_name, t.owner_id, t.owner_type
         FROM desk_task t
         LEFT JOIN agent a ON t.owner_type = 'agent' AND a.id = t.owner_id
         LEFT JOIN app_user u ON t.owner_type = 'human' AND u.id = t.owner_id
        WHERE t.project_id = $1 ORDER BY t.sequence, t.created_at`,
      [project.id]
    );
    if (!tasks.some((task) => task.status !== "listo")) continue;
    const agentIds = [...new Set(tasks.filter((task) => task.owner_type === "agent" && task.owner_id).map((task) => task.owner_id!))];
    const [active] = await runtime.db.query(
      `SELECT 1 FROM job WHERE room_id = $1 AND status IN ('queued', 'running', 'waiting')
         AND ($2::uuid[] IS NULL OR agent_id = ANY($2::uuid[]))
       UNION ALL SELECT 1 FROM agent_inbox WHERE room_id = $1 AND status = 'pending' AND ($2::uuid[] IS NULL OR agent_id = ANY($2::uuid[]))
       UNION ALL SELECT 1 FROM agent_timer WHERE room_id = $1 AND status = 'armed' AND fire_at > $3 AND ($2::uuid[] IS NULL OR agent_id = ANY($2::uuid[]))
       UNION ALL SELECT 1 FROM message WHERE room_id = $1 AND created_at > $3`,
      [project.room_id, agentIds.length ? agentIds : null, new Date(now.getTime() - 10 * 60_000)]
    );
    if (active) continue;
    const blocked = tasks.filter((task) => task.status === "bloqueado");
    const open = tasks.filter((task) => task.status !== "listo");
    const list = open.slice(0, 12).map((task) => `· [${task.status}] ${task.title} — ${task.owner_name ?? "sin responsable"}`).join("\n");
    if (project.coordinator_type === "agent") {
      const [prior] = await runtime.db.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM agent_inbox
          WHERE room_id = $1 AND agent_id = $2 AND summary = 'Control de proyecto' AND created_at >= $3::timestamptz - interval '2 hours'`,
        [project.room_id, project.coordinator_id, now]
      );
      if ((prior?.n ?? 0) >= SENTINEL_CAP) {
        // Si el coordinador agotó sus despertares, el proyecto pasa a una persona.
        await raiseAlert(runtime.db, {
          orgId: project.org_id, roomId: project.room_id, kind: "stuck", projectId: project.id,
          agentId: project.coordinator_id,
          title: `Proyecto sin avance: ${project.title}`.slice(0, 220),
          reason: `El proyecto «${project.title}» sigue abierto con ${open.length} tarea(s) sin cerrar y su coordinador agotó ${SENTINEL_CAP} controles en 2 horas.\n${list}`.slice(0, 1200),
          needed: "Revisá qué falta, reasigná lo que no tiene dueño y destrabá lo bloqueado. El aviso se repite hasta que todas las tareas estén listas.",
          dedupeKey: `watch_cap:project:${project.id}`
        });
        touched += 1;
        continue;
      }
      const saved = await enqueueInbox(runtime.db, { orgId: project.org_id, principal: { type: "agent", id: project.coordinator_id } }, project.room_id, project.coordinator_id, {
        source: "schedule",
        summary: "Control de proyecto",
        detail: [
          `El proyecto «${project.title}» sigue abierto y nadie lo está trabajando.`,
          `Faltan ${open.length} tarea(s)${blocked.length ? `, ${blocked.length} bloqueada(s)` : ""}:`,
          list,
          "Próximo paso: destrabá lo bloqueado, asigná lo que no tiene dueño y pedí el avance concreto. No cierres el proyecto hasta que todas las tareas estén listas."
        ].join("\n").slice(0, 4000),
        idempotencyKey: `project-watch:${project.id}:${bucket}`
      });
      if (saved.created) touched += 1;
      continue;
    }
    await raiseAlert(runtime.db, {
      orgId: project.org_id, roomId: project.room_id, kind: "stuck", projectId: project.id,
      agentId: agentIds[0] ?? null,
      title: `Proyecto abierto: ${project.title}`.slice(0, 220),
      reason: `Quedan ${open.length} tarea(s) sin cerrar y nadie está trabajando.${blocked.length ? ` ${blocked.length} bloqueada(s).` : ""}\n${list}`.slice(0, 1200),
      needed: "Revisá qué falta, asigná lo que no tiene dueño y destrabá lo bloqueado. El aviso se repite hasta que todas las tareas estén listas.",
      dedupeKey: `project-watch:${project.id}:${bucket}`
    });
    touched += 1;
  }
  return touched;
}

/** Aprobaciones que llevan rato pendientes: una entrada con dueño y la acción concreta. */
export async function watchPendingApprovals(runtime: Runtime, now = new Date()): Promise<number> {
  const expired = await expireOverdueApprovals(runtime.db, now);
  const rows = await runtime.db.query<{
    id: string; org_id: string; room_id: string; tool_id: string; requested_by_type: "human" | "agent";
    requested_by_id: string; job_id: string; created_at: Date;
  }>(
    `SELECT a.id, a.org_id, a.room_id, a.tool_id, a.requested_by_type, a.requested_by_id, a.job_id, a.created_at
       FROM tool_approval a JOIN room r ON r.id = a.room_id AND r.archived_at IS NULL
      WHERE a.status = 'pending' AND r.always_on_paused = false
        AND a.created_at <= $1::timestamptz - interval '15 minutes'
        AND a.expires_at > $1
      LIMIT 20`,
    [now]
  );
  let touched = expired;
  for (const approval of rows) {
    const tool = approval.tool_id;
    const alert = await raiseAlert(runtime.db, {
      orgId: approval.org_id, roomId: approval.room_id, kind: "stuck",
      agentId: approval.requested_by_type === "agent" ? approval.requested_by_id : null,
      title: `Aprobación pendiente: ${tool}`.slice(0, 220),
      reason: `La herramienta ${tool} espera una decisión humana desde ${new Date(approval.created_at).toISOString().slice(0, 16).replace("T", " ")}.`,
      needed: `Aprobá o rechazá ${tool} en Aprobaciones. Si falta contexto, pedí la evidencia antes de decidir.`,
      dedupeKey: `approval:${approval.id}`
    });
    if (alert.created) {
      touched += 1;
      await runtime.db.query("UPDATE tool_approval SET escalated_at = now() WHERE id = $1 AND escalated_at IS NULL", [approval.id]);
    }
  }
  await runtime.db.query(
    `UPDATE alert SET status = 'resolved', resolved_at = now()
      WHERE status = 'open' AND dedupe_key LIKE 'approval:%'
        AND NOT EXISTS (
          SELECT 1 FROM tool_approval a WHERE 'approval:' || a.id::text = alert.dedupe_key AND a.status = 'pending'
        )`
  );
  return touched;
}

const SENTINEL_EVERY_MS = 150_000;
let lastSentinelPass = 0;

/**
 * Cada cuánto corre el barrido de avisos. El pulso drena cada 15 s; cerrar avisos y
 * recordar cada 5 minutos alcanza y no castiga la base.
 */
const SWEEP_EVERY_MS = 5 * 60_000;
let lastSweepPass = 0;
let sweepRunning = false;

/**
 * Barrido de avisos: cierra los que ya no aplican, cierra proyectos terminados y manda
 * recordatorios. Usa la idempotencia que ya tiene el módulo: cada cierre es un UPDATE con
 * `status = 'open'` y cada mensaje va con su clave de idempotencia, así dos pasadas
 * simultáneas no cierran dos veces ni duplican recordatorios. El guard de proceso evita
 * solaparlas en esta instancia. Un error se loguea y el drenaje sigue.
 */
async function sweepAlertsSafely(runtime: Runtime, now: Date): Promise<void> {
  if (sweepRunning || now.getTime() - lastSweepPass < SWEEP_EVERY_MS) return;
  lastSweepPass = now.getTime();
  sweepRunning = true;
  try {
    await sweepAlerts(runtime.db, now);
    // Un despliegue cortado deja su commit bloqueado: el mismo barrido lo libera.
    await releaseStaleDeployRuns(runtime.db, now);
  } catch (error) {
    runtime.log.error({ err: error }, "Falló el barrido de avisos; el drenaje sigue");
  } finally {
    sweepRunning = false;
  }
}

/** Temporizadores vencidos entran a la bandeja; cada agente tiene como mucho una sesión abierta. */
export async function drainInbox(runtime: Runtime, now = new Date()): Promise<{ fired: number; claimed: number; rescued: number }> {
  const rescued = await rescueStalls(runtime, now);
  await handOffBuild(runtime, now);
  await watchPause(runtime, now);
  // Primero se cierra lo viejo; después los vigilantes abren los avisos nuevos.
  await sweepAlertsSafely(runtime, now);
  if (now.getTime() - lastSentinelPass >= SENTINEL_EVERY_MS) {
    lastSentinelPass = now.getTime();
    await watchCoordination(runtime, now);
    await watchAgreement(runtime, now);
    await watchTasks(runtime, now);
    await watchProjects(runtime, now);
    await watchPendingApprovals(runtime, now);
  }
  const fired = await fireTimers(runtime.db, now);
  const claimed = await claimInbox(runtime, now);
  return { fired, claimed, rescued };
}

registerContextProvider({
  name: "agent-memory",
  order: 45,
  async provide({ db, room, agent }) {
    const rows = await db.query<{ path: string; content: string }>(
      "SELECT path, left(content, 400) AS content FROM agent_memory WHERE agent_id = $1 AND room_id = $2 ORDER BY path LIMIT 20",
      [agent.id, room.id]
    );
    if (!rows.length) return null;
    return {
      key: "agent-memory",
      title: "Memoria entre sesiones",
      content: rows.map((row) => `### ${row.path}\n${row.content}`).join("\n\n")
    };
  }
});

registerJobHandler(AGENT_WAKE_JOB, {
  async run(ctx) {
    const { job, runtime } = ctx;
    const inboxId = String(job.payload.inboxId ?? "");
    const instruction = String(job.payload.instruction ?? "");
    // Un despertar de la mesa continúa la tarea apenas termina esta vuelta. Sin esto el ciclo
    // dependía sólo de los vigilantes y la tarea podía quedarse esperando sin motivo.
    const [inbox] = isUuid(inboxId)
      ? await runtime.db.query<{ summary: string }>("SELECT summary FROM agent_inbox WHERE id = $1", [inboxId])
      : [];
    const before = inbox && TASK_WAKES.has(inbox.summary) && job.room_id && job.agent_id
      ? await activeTaskOf(runtime.db, job.room_id, job.agent_id)
      : null;
    const result = await runAgent(runtime, ctx, {
      orgId: job.org_id,
      roomId: job.room_id!,
      agentId: job.agent_id!,
      instruction,
      postReply: false,
      taskContext: WAKE_CONTEXT
    });
    const delivered = await ctx.commitStep("deliver", async (tx) => deliverWake(tx, job, inboxId, result.text));
    if (before) {
      try {
        await ctx.memo("desk-continue", async () => afterTaskTurn(runtime.db, {
          orgId: job.org_id,
          roomId: job.room_id!,
          agentId: job.agent_id!,
          jobId: job.id,
          before,
          calls: result.toolCalls
        }));
      } catch (error) {
        runtime.log.warn?.({ err: error, jobId: job.id }, "No se pudo continuar la tarea después del despertar");
      }
    }
    return delivered;
  },
  async onFailed(runtime, job, error) {
    const inboxId = String(job.payload.inboxId ?? "");
    if (!isUuid(inboxId)) return;
    await runtime.db.query("UPDATE agent_inbox SET status = 'failed', updated_at = now() WHERE id = $1 AND status = 'claimed'", [inboxId]);
    await failTaskWake(runtime, job, error);
  }
});

/** Un despertar de tarea que falla de forma definitiva frena la tarea con un aviso para una persona. */
export async function failTaskWake(runtime: Runtime, job: Pick<JobRow, "org_id" | "room_id" | "agent_id" | "payload">, error: { code: string; message: string }): Promise<boolean> {
  const inboxId = String(job.payload.inboxId ?? "");
  if (!isUuid(inboxId) || !job.room_id || !job.agent_id) return false;
  const [inbox] = await runtime.db.query<{ summary: string }>("SELECT summary FROM agent_inbox WHERE id = $1", [inboxId]);
  if (!inbox || !TASK_WAKES.has(inbox.summary)) return false;
  const task = await activeTaskOf(runtime.db, job.room_id, job.agent_id);
  if (!task || task.status === "bloqueado") return false;
  await blockAndAlert(runtime.db, {
    orgId: job.org_id,
    roomId: job.room_id,
    agentId: job.agent_id,
    task,
    kind: "stuck",
    reason: `La sesión del agente falló: ${error.message}`.slice(0, 300),
    needed: "Revisá la credencial o el error y usá Reintentar en la tarea."
  });
  return true;
}

async function deliverWake(tx: Db, job: JobRow, inboxId: string, text: string) {
  const actor: Actor = { orgId: job.org_id, principal: { type: "agent", id: job.agent_id! } };
  const [chosen] = await tx.query<{ outcome: "message" | "silent" | "confirm"; body: string }>(
    "SELECT outcome, body FROM agent_outbox WHERE job_id = $1",
    [job.id]
  );
  let outcome = chosen?.outcome ?? inferOutcome(text);
  const body = stripToolEcho(chosen?.body || text);
  let messageId: string | null = null;
  if (outcome !== "silent" && body) {
    const posted = (outcome === "confirm" ? `Para seguir necesito un sí:\n\n${body}` : body).slice(0, 12_000);
    const [last] = await tx.query<{ text: string }>(
      "SELECT text FROM message WHERE room_id = $1 AND author_type = 'agent' AND author_id = $2 ORDER BY seq DESC LIMIT 1",
      [job.room_id, job.agent_id]
    );
    if (last && last.text.trim() === posted.trim()) {
      outcome = "silent";
    } else {
      const { message } = await messages.postMessage(tx, actor, job.room_id!, {
        idempotencyKey: `job:${job.id}:wake`,
        text: posted
      });
      messageId = message.id;
    }
  }
  await tx.query(
    `INSERT INTO agent_outbox (id, org_id, room_id, agent_id, job_id, inbox_id, outcome, body, message_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (job_id) DO UPDATE SET outcome = EXCLUDED.outcome, body = EXCLUDED.body, message_id = EXCLUDED.message_id, inbox_id = EXCLUDED.inbox_id`,
    [newId(), job.org_id, job.room_id, job.agent_id, job.id, isUuid(inboxId) ? inboxId : null, outcome, body.slice(0, 12_000), messageId]
  );
  if (isUuid(inboxId)) {
    await tx.query("UPDATE agent_inbox SET status = 'done', updated_at = now() WHERE id = $1", [inboxId]);
  }
  await emit(tx, {
    orgId: job.org_id, roomId: job.room_id, type: AlwaysOnEvents.delivered,
    payload: { inboxId, agentId: job.agent_id, outcome, messageId }, actor: actor.principal
  });
  if (job.room_id) await publishPulse(tx, job.org_id, job.room_id);
  return { outcome, messageId };
}

export async function listInbox(q: Queryable, actor: Actor, roomId: string, agentId: string) {
  const { room } = await requireRoomAccess(q, actor, roomId);
  await agentInRoom(q, actor.orgId, room.id, agentId);
  const rows = await q.query<InboxRow>(
    "SELECT * FROM agent_inbox WHERE room_id = $1 AND agent_id = $2 ORDER BY created_at DESC LIMIT 30",
    [room.id, agentId]
  );
  return rows.map((row) => ({
    id: row.id, source: row.source, summary: row.summary, status: row.status,
    notBefore: new Date(row.not_before).toISOString(), createdAt: new Date(row.created_at).toISOString()
  }));
}

export async function postInbox(db: Db, actor: Actor, roomId: string, agentId: string, input: z.infer<typeof inboxInput>) {
  return db.tx(async (q) => {
    const { room, role } = await requireRoomAccess(q, actor, roomId);
    editor(actor, role);
    return enqueueInbox(q, actor, room.id, agentId, {
      ...input,
      notBefore: input.notBefore ? new Date(input.notBefore) : undefined
    });
  });
}

export async function postTimer(db: Db, actor: Actor, roomId: string, agentId: string, input: z.infer<typeof timerInput>) {
  return db.tx(async (q) => {
    const { room, role } = await requireRoomAccess(q, actor, roomId);
    editor(actor, role);
    return armTimer(q, actor, room.id, agentId, { ...input, fireAt: new Date(input.fireAt) });
  });
}

export async function setRoomPaused(db: Db, actor: Actor, roomId: string, paused: boolean) {
  return db.tx(async (q) => {
    const { room, role } = await requireRoomAccess(q, actor, roomId);
    editor(actor, role);
    await q.query("UPDATE room SET always_on_paused = $2 WHERE id = $1", [room.id, paused]);
    await publishPulse(q, actor.orgId, room.id);
    return roomPulse(q, room.id);
  });
}

export async function stopRoomJobs(db: Db, actor: Actor, roomId: string) {
  return db.tx(async (q) => {
    const { room, role } = await requireRoomAccess(q, actor, roomId);
    editor(actor, role);
    const jobs = await q.query("UPDATE job SET status = 'cancelled' WHERE room_id = $1 AND status IN ('queued', 'running', 'waiting') RETURNING id", [room.id]);
    await q.query("UPDATE agent_timer SET status = 'cancelled' WHERE room_id = $1 AND status = 'armed'", [room.id]);
    await q.query("UPDATE agent_inbox SET status = 'cancelled' WHERE room_id = $1 AND status = 'pending'", [room.id]);
    await publishPulse(q, actor.orgId, room.id);
    return { stopped: jobs.length, pulse: await roomPulse(q, room.id) };
  });
}

export async function setRoomAutonomy(db: Db, actor: Actor, roomId: string, level: "supervised" | "semi" | "autonomous") {
  return db.tx(async (q) => {
    const { room, role } = await requireRoomAccess(q, actor, roomId);
    editor(actor, role);
    await q.query("UPDATE room SET autonomy_level = $2 WHERE id = $1", [room.id, level]);
    // El modo reparte qué escrituras del repositorio corren solas. Fusionar, desplegar o reiniciar
    // producción son puertas duras: siempre necesitan una aprobación humana registrada, así que
    // su aprobación queda encendida en todos los modos (si se apagara, la tool se negaría con
    // approval_required y no habría forma de aprobar el paso).
    const ghWrite = ["github.create_branch", "github.commit_files", "github.open_pr"];
    const ghGate = ["github.merge_pr"];
    const opsGate = ["deploy.trigger", "ops.deploy", "ops.restart_agora"];
    const settings: Array<[string[], boolean]> = [
      [ghWrite, level === "supervised"],
      [ghGate, true],
      [opsGate, true]
    ];
    for (const [toolIds, requiresApproval] of settings) {
      for (const toolId of toolIds) {
        await q.query(
          `INSERT INTO room_tool_setting (room_id, tool_id, enabled, requires_approval, config, updated_by_type, updated_by_id)
           VALUES ($1, $2, NULL, $3, '{}'::jsonb, 'human', $4)
           ON CONFLICT (room_id, tool_id) DO UPDATE SET requires_approval = EXCLUDED.requires_approval, updated_at = now()`,
          [room.id, toolId, requiresApproval, actor.principal.id]
        );
      }
    }
    await publishPulse(q, actor.orgId, room.id);
    return roomPulse(q, room.id);
  });
}
