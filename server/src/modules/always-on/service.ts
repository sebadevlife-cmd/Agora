import { z } from "zod";
import { requireRoomAccess } from "../../lib/access.ts";
import { isUuid, type Db, type Queryable } from "../../lib/db.ts";
import { badRequest, forbidden, notFound } from "../../lib/errors.ts";
import { newId } from "../../lib/ids.ts";
import { emit } from "../../lib/outbox.ts";
import type { Actor } from "../../lib/principal.ts";
import { registerContextProvider } from "../agents/context.ts";
import { runAgent } from "../agents/runtime.ts";
import { registerJobHandler, type JobRow } from "../jobs/queue.ts";
import type { Runtime } from "../jobs/runtime.ts";
import * as messages from "../messages/service.ts";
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
const SENTINEL_CAP = 3;

/** Un mensaje que promete seguir o admite que no cerró. */
export function isStall(text: string): boolean {
  return STALL.test(text);
}

/** Sin session.deliver, un cierre vacío no entra a la sala. */
export function inferOutcome(text: string): "message" | "silent" {
  const trimmed = text.trim();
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
          SELECT 1 FROM job
           WHERE job.room_id = agent_inbox.room_id AND job.agent_id = agent_inbox.agent_id
             AND job.kind = ANY($2::text[]) AND job.status IN ('queued', 'running', 'waiting')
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
        `SELECT 1 FROM job WHERE room_id = $1 AND agent_id = $2 AND kind = ANY($3::text[]) AND status IN ('queued', 'running', 'waiting')`,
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
const BACK = /backend|api|servidor|opacador|dispatcher|pii|persistenc|endpoint/;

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
    else {
      backend.push(line);
      frontend.push(line);
    }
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

/** Cruza cada tarea del plan con un reporte del chat y devuelve las líneas que hay que publicar. */
export function planUpdates(taskLines: string[], reports: { slug: string; text: string }[]): string[] {
  const updates: string[] = [];
  for (const line of taskLines) {
    if (!/^tarea\s*:/i.test(line.trim())) continue;
    const body = line.replace(/^tarea\s*:\s*/i, "").replace(/\s+[-—–]\s+(pendiente|en curso|listo|hecho|bloqueado|bloqueada)\b.*$/i, "").trim();
    const words = topicalWords(body);
    const report = reports.find((item) => {
      const shared = words.filter((word) => topicalWords(item.text).includes(word));
      return shared.length >= 2;
    });
    const status = report ? reportStatus(report.text) : null;
    if (!report || !status) continue;
    updates.push(`Tarea: ${body} — ${status}`);
    updates.push(`Avance: ${report.slug} — ${report.text.replace(/\s+/g, " ").trim().slice(0, 160)}`);
  }
  return updates;
}

/** El plan sigue abierto si hay tareas y ninguna vuelta las marcó todas como listas. */
export function planNeedsWatch(lines: string[]): boolean {
  const tasks = lines.map((line) => line.trim()).filter((line) => TASK_LINE.test(line));
  return tasks.some((line) => /^tarea\s*:/i.test(line)) && !tasks.every((line) => DONE_PLAN.test(line));
}

/** Quien coordinó el plan vuelve a leer el chat, pedir lo que falta y anotar el avance en la mesa. */
export async function watchCoordination(runtime: Runtime, now = new Date()): Promise<number> {
  const rooms = await runtime.db.query<{ org_id: string; room_id: string }>(
    `SELECT DISTINCT r.org_id, m.room_id
       FROM message m
       JOIN room r ON r.id = m.room_id AND r.archived_at IS NULL
      WHERE m.author_type = 'agent'
        AND m.created_at <= $1::timestamptz - interval '2 minutes'
        AND m.created_at >= $1::timestamptz - interval '2 hours'`,
    [now]
  );
  let watched = 0;
  const bucket = Math.floor(now.getTime() / 300_000);
  for (const room of rooms) {
    const recent = await runtime.db.query<{ id: string; text: string; slug: string; agent_id: string; created_at: Date }>(
      `SELECT m.id, m.text, a.slug, a.id AS agent_id, m.created_at
         FROM message m JOIN agent a ON a.id = m.author_id
        WHERE m.room_id = $1 AND m.author_type = 'agent'
          AND m.created_at >= $2::timestamptz - interval '2 hours'
        ORDER BY m.created_at DESC LIMIT 12`,
      [room.room_id, now]
    );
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

/** Temporizadores vencidos entran a la bandeja; cada agente tiene como mucho una sesión abierta. */
export async function drainInbox(runtime: Runtime, now = new Date()): Promise<{ fired: number; claimed: number; rescued: number }> {
  const rescued = await rescueStalls(runtime, now);
  await handOffBuild(runtime, now);
  await watchCoordination(runtime, now);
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
    const result = await runAgent(runtime, ctx, {
      orgId: job.org_id,
      roomId: job.room_id!,
      agentId: job.agent_id!,
      instruction,
      postReply: false,
      taskContext: WAKE_CONTEXT
    });
    return ctx.commitStep("deliver", async (tx) => deliverWake(tx, job, inboxId, result.text));
  },
  async onFailed(runtime, job) {
    const inboxId = String(job.payload.inboxId ?? "");
    if (!isUuid(inboxId)) return;
    await runtime.db.query("UPDATE agent_inbox SET status = 'failed', updated_at = now() WHERE id = $1 AND status = 'claimed'", [inboxId]);
  }
});

async function deliverWake(tx: Db, job: JobRow, inboxId: string, text: string) {
  const actor: Actor = { orgId: job.org_id, principal: { type: "agent", id: job.agent_id! } };
  const [chosen] = await tx.query<{ outcome: "message" | "silent" | "confirm"; body: string }>(
    "SELECT outcome, body FROM agent_outbox WHERE job_id = $1",
    [job.id]
  );
  const outcome = chosen?.outcome ?? inferOutcome(text);
  const body = (chosen?.body || text).trim();
  let messageId: string | null = null;
  if (outcome !== "silent" && body) {
    const posted = outcome === "confirm" ? `Para seguir necesito un sí:\n\n${body}` : body;
    const { message } = await messages.postMessage(tx, actor, job.room_id!, {
      idempotencyKey: `job:${job.id}:wake`,
      text: posted.slice(0, 12_000)
    });
    messageId = message.id;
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
