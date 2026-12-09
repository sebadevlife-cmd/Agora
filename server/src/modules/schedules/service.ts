import { createHash } from "node:crypto";
import { z } from "zod";
import { requireRoomAccess } from "../../lib/access.ts";
import { isUuid, json, type Db, type Queryable } from "../../lib/db.ts";
import { badRequest, forbidden, notFound } from "../../lib/errors.ts";
import { newId } from "../../lib/ids.ts";
import { emit } from "../../lib/outbox.ts";
import type { Actor, Principal } from "../../lib/principal.ts";
import { requestAgentTask } from "../agents/service.ts";
import { registerJobHandler, type JobRow } from "../jobs/queue.ts";
import type { Runtime } from "../jobs/runtime.ts";
import { effectiveDefinition } from "../workflows/registry.ts";
import { startRun } from "../workflows/service.ts";
import { CronError, isValidTimeZone, nextRun, parseCron, upcoming } from "./cron.ts";
import { ScheduleEvents } from "./events.ts";

export const SCHEDULE_FIRE_JOB = "schedule.fire";
export const DEFAULT_TIMEZONE = "Europe/Madrid";

export interface ScheduleRow {
  id: string;
  org_id: string;
  room_id: string;
  name: string;
  description: string;
  cron: string;
  timezone: string;
  target_type: "workflow" | "agent_task";
  target: Record<string, unknown>;
  enabled: boolean;
  catch_up: "skip" | "run_once";
  overlap: "skip" | "allow";
  jitter_seconds: number;
  next_run_at: Date | null;
  last_slot_at: Date | null;
  seed_key: string | null;
  created_by_type: "human" | "agent";
  created_by_id: string;
  created_at: Date;
  updated_at: Date;
}

export interface ScheduleRunRow {
  id: string;
  schedule_id: string;
  org_id: string;
  room_id: string;
  slot_at: Date;
  run_at: Date;
  idempotency_key: string;
  trigger: "cron" | "catch_up" | "manual";
  status: "queued" | "started" | "skipped_overlap" | "skipped_catch_up" | "failed";
  job_id: string | null;
  workflow_run_id: string | null;
  agent_job_id: string | null;
  error: { code: string; message: string } | null;
  created_at: Date;
  updated_at: Date;
}

export const targetSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("workflow"),
    workflowId: z.string().regex(/^[a-z0-9][a-z0-9_.-]{1,62}$/),
    inputs: z.record(z.string(), z.unknown()).default({})
  }),
  z.object({
    type: z.literal("agent_task"),
    agentId: z.string().uuid(),
    instruction: z.string().trim().min(1).max(12000),
    model: z.string().max(120).optional()
  })
]);
export type ScheduleTarget = z.infer<typeof targetSchema>;

export const scheduleInputSchema = z.object({
  name: z.string().trim().min(1).max(120),
  description: z.string().max(500).optional(),
  cron: z.string().trim().min(1).max(120),
  timezone: z.string().max(64).optional(),
  target: targetSchema,
  enabled: z.boolean().optional(),
  catchUp: z.enum(["skip", "run_once"]).optional(),
  overlap: z.enum(["skip", "allow"]).optional(),
  jitterSeconds: z.number().int().min(0).max(3600).optional()
});
export type ScheduleInput = z.infer<typeof scheduleInputSchema>;
export const schedulePatchSchema = scheduleInputSchema.partial();

const iso = (value: Date | null) => (value ? new Date(value).toISOString() : null);

function targetOf(row: ScheduleRow): ScheduleTarget {
  return { type: row.target_type, ...row.target } as ScheduleTarget;
}

export function toScheduleDto(row: ScheduleRow) {
  let preview: string[] = [];
  try {
    preview = row.enabled ? upcoming(parseCron(row.cron), row.timezone, new Date(), 3).map((d) => d.toISOString()) : [];
  } catch {
    preview = [];
  }
  return {
    id: row.id,
    roomId: row.room_id,
    name: row.name,
    description: row.description,
    cron: row.cron,
    timezone: row.timezone,
    target: targetOf(row),
    enabled: row.enabled,
    catchUp: row.catch_up,
    overlap: row.overlap,
    jitterSeconds: row.jitter_seconds,
    nextRunAt: iso(row.next_run_at),
    lastSlotAt: iso(row.last_slot_at),
    upcoming: preview,
    seedKey: row.seed_key,
    createdBy: { type: row.created_by_type, id: row.created_by_id } as Principal,
    createdAt: iso(row.created_at)!,
    updatedAt: iso(row.updated_at)!
  };
}
export type ScheduleDto = ReturnType<typeof toScheduleDto>;

export function toRunDto(row: ScheduleRunRow & { effective_status?: string | null }) {
  return {
    id: row.id,
    scheduleId: row.schedule_id,
    slotAt: iso(row.slot_at)!,
    runAt: iso(row.run_at)!,
    trigger: row.trigger,
    status: row.status,
    /** Estado del trabajo disparado (workflow o tarea): running, succeeded, failed... */
    outcome: row.effective_status ?? null,
    jobId: row.job_id,
    workflowRunId: row.workflow_run_id,
    agentJobId: row.agent_job_id,
    error: row.error,
    createdAt: iso(row.created_at)!
  };
}

function validateCron(cron: string, timezone: string) {
  if (!isValidTimeZone(timezone)) throw badRequest("invalid_timezone", `La zona horaria «${timezone}» no existe (usá un nombre IANA, p. ej. Europe/Madrid).`);
  try {
    return parseCron(cron);
  } catch (error) {
    if (error instanceof CronError) throw badRequest("invalid_cron", `La expresión cron no es válida: ${error.message}`);
    throw error;
  }
}

export function computeNextRun(cron: string, timezone: string, after: Date): Date | null {
  return nextRun(parseCron(cron), timezone, after);
}

async function validateTarget(q: Queryable, actor: Actor, roomId: string, target: ScheduleTarget) {
  if (target.type === "workflow") {
    await effectiveDefinition(q, actor.orgId, roomId, target.workflowId);
    return;
  }
  const [agent] = await q.query(
    `SELECT 1 FROM room_membership m JOIN agent a ON a.id = m.principal_id AND a.org_id = $3
      WHERE m.room_id = $1 AND m.principal_type = 'agent' AND m.principal_id = $2 AND m.role = 'agent' AND a.archived_at IS NULL`,
    [roomId, target.agentId, actor.orgId]
  );
  if (!agent) throw badRequest("invalid_agent", "Ese agente no puede trabajar en esta sala.");
}

function requireEditor(actor: Actor, role: string) {
  if (actor.principal.type !== "human" || (role !== "owner" && role !== "editor")) {
    throw forbidden("Sólo quienes editan la sala pueden programar rutinas.");
  }
}

async function loadSchedule(q: Queryable, roomId: string, scheduleId: string, forUpdate = false): Promise<ScheduleRow> {
  if (!isUuid(scheduleId)) throw notFound("No encontramos esa rutina.");
  const [row] = await q.query<ScheduleRow>(
    `SELECT * FROM schedule WHERE id = $1 AND room_id = $2${forUpdate ? " FOR UPDATE" : ""}`,
    [scheduleId, roomId]
  );
  if (!row) throw notFound("No encontramos esa rutina.");
  return row;
}

// --- CRUD -------------------------------------------------------------------------

export async function listRoomSchedules(q: Queryable, actor: Actor, roomId: string) {
  const { room } = await requireRoomAccess(q, actor, roomId);
  const rows = await q.query<ScheduleRow>("SELECT * FROM schedule WHERE room_id = $1 ORDER BY name, created_at", [room.id]);
  return rows.map(toScheduleDto);
}

/** Rutinas de la organización: las de las salas donde participás (todas si sos admin). */
export async function listOrgSchedules(q: Queryable, actor: Actor) {
  const [user] = actor.principal.type === "human"
    ? await q.query<{ org_role: string }>("SELECT org_role FROM app_user WHERE id = $1 AND org_id = $2", [actor.principal.id, actor.orgId])
    : [];
  const rows = await q.query<ScheduleRow & { room_name: string }>(
    `SELECT s.*, r.name AS room_name FROM schedule s JOIN room r ON r.id = s.room_id
      WHERE s.org_id = $1
        AND ($2 OR EXISTS (SELECT 1 FROM room_membership m WHERE m.room_id = s.room_id AND m.principal_type = $3 AND m.principal_id = $4))
      ORDER BY s.next_run_at NULLS LAST, s.name`,
    [actor.orgId, user?.org_role === "admin", actor.principal.type, actor.principal.id]
  );
  return rows.map((row) => ({ ...toScheduleDto(row), roomName: row.room_name }));
}

export async function getSchedule(q: Queryable, actor: Actor, roomId: string, scheduleId: string) {
  const { room } = await requireRoomAccess(q, actor, roomId);
  return toScheduleDto(await loadSchedule(q, room.id, scheduleId));
}

export async function createScheduleTx(q: Queryable, actor: Actor, roomId: string, input: ScheduleInput & { seedKey?: string }, now = new Date()) {
  const { room, role } = await requireRoomAccess(q, actor, roomId, "write");
  requireEditor(actor, role);
  const timezone = input.timezone ?? DEFAULT_TIMEZONE;
  const spec = validateCron(input.cron, timezone);
  await validateTarget(q, actor, room.id, input.target);
  const enabled = input.enabled ?? true;
  const { type, ...target } = input.target;
  const [row] = await q.query<ScheduleRow>(
    `INSERT INTO schedule (id, org_id, room_id, name, description, cron, timezone, target_type, target, enabled, catch_up, overlap,
                           jitter_seconds, next_run_at, seed_key, created_by_type, created_by_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12, $13, $14, $15, $16, $17)
     ON CONFLICT DO NOTHING
     RETURNING *`,
    [newId(), actor.orgId, room.id, input.name, input.description ?? "", input.cron.trim(), timezone, type, json(target), enabled,
      input.catchUp ?? "skip", input.overlap ?? "skip", input.jitterSeconds ?? 0, enabled ? nextRun(spec, timezone, now) : null,
      input.seedKey ?? null, actor.principal.type, actor.principal.id]
  );
  if (!row) return null;
  const dto = toScheduleDto(row);
  await emit(q, { orgId: actor.orgId, roomId: room.id, type: ScheduleEvents.created, payload: { schedule: dto }, actor: actor.principal });
  return dto;
}

export async function createSchedule(db: Db, actor: Actor, roomId: string, input: ScheduleInput) {
  const dto = await db.tx((q) => createScheduleTx(q, actor, roomId, input));
  if (!dto) throw badRequest("schedule_exists", "Ya existe esa rutina.");
  return dto;
}

export async function updateSchedule(db: Db, actor: Actor, roomId: string, scheduleId: string, patch: z.infer<typeof schedulePatchSchema>, now = new Date()) {
  return db.tx(async (q) => {
    const { room, role } = await requireRoomAccess(q, actor, roomId, "write");
    requireEditor(actor, role);
    const current = await loadSchedule(q, room.id, scheduleId, true);
    const cron = patch.cron ?? current.cron;
    const timezone = patch.timezone ?? current.timezone;
    const spec = validateCron(cron, timezone);
    const target = patch.target ?? targetOf(current);
    if (patch.target) await validateTarget(q, actor, room.id, patch.target);
    const enabled = patch.enabled ?? current.enabled;
    const timing = patch.cron !== undefined || patch.timezone !== undefined || (patch.enabled !== undefined && patch.enabled !== current.enabled);
    // Al reanudar o cambiar el cron se parte de ahora: una pausa no genera ejecuciones atrasadas.
    const next = !enabled ? null : timing || !current.next_run_at ? nextRun(spec, timezone, now) : current.next_run_at;
    const { type, ...targetBody } = target;
    const [row] = await q.query<ScheduleRow>(
      `UPDATE schedule SET name = $2, description = $3, cron = $4, timezone = $5, target_type = $6, target = $7::jsonb, enabled = $8,
              catch_up = $9, overlap = $10, jitter_seconds = $11, next_run_at = $12, updated_at = now()
        WHERE id = $1 RETURNING *`,
      [current.id, patch.name ?? current.name, patch.description ?? current.description, cron.trim(), timezone, type, json(targetBody), enabled,
        patch.catchUp ?? current.catch_up, patch.overlap ?? current.overlap, patch.jitterSeconds ?? current.jitter_seconds, next]
    );
    const dto = toScheduleDto(row!);
    await emit(q, { orgId: actor.orgId, roomId: room.id, type: ScheduleEvents.updated, payload: { schedule: dto }, actor: actor.principal });
    return dto;
  });
}

export async function deleteSchedule(db: Db, actor: Actor, roomId: string, scheduleId: string) {
  await db.tx(async (q) => {
    const { room, role } = await requireRoomAccess(q, actor, roomId, "write");
    requireEditor(actor, role);
    const current = await loadSchedule(q, room.id, scheduleId, true);
    await q.query("DELETE FROM schedule WHERE id = $1", [current.id]);
    await emit(q, { orgId: actor.orgId, roomId: room.id, type: ScheduleEvents.deleted, payload: { scheduleId: current.id }, actor: actor.principal });
  });
}

const RUN_STATUS_SQL = `
  CASE
    WHEN r.workflow_run_id IS NOT NULL THEN wr.status
    WHEN r.agent_job_id IS NOT NULL THEN aj.status
    WHEN r.job_id IS NOT NULL THEN CASE WHEN fj.status = 'succeeded' THEN 'started' ELSE fj.status END
    ELSE NULL
  END`;

export async function listRuns(q: Queryable, actor: Actor, roomId: string, scheduleId: string, limit = 20) {
  const { room } = await requireRoomAccess(q, actor, roomId);
  const schedule = await loadSchedule(q, room.id, scheduleId);
  const rows = await q.query<ScheduleRunRow & { effective_status: string | null }>(
    `SELECT r.*, ${RUN_STATUS_SQL} AS effective_status
       FROM schedule_run r
       LEFT JOIN job fj ON fj.id = r.job_id
       LEFT JOIN workflow_run wr ON wr.id = r.workflow_run_id
       LEFT JOIN job aj ON aj.id = r.agent_job_id
      WHERE r.schedule_id = $1 ORDER BY r.slot_at DESC LIMIT $2`,
    [schedule.id, limit]
  );
  return rows.map(toRunDto);
}

// --- Disparo ------------------------------------------------------------------------

export interface SchedulerOptions {
  /** Una franja que llega con más atraso que esto se considera perdida (aplica catch_up). */
  graceMs: number;
}

/** ¿La ejecución anterior sigue activa? (para overlap = skip). */
async function hasActiveRun(q: Queryable, scheduleId: string): Promise<boolean> {
  const rows = await q.query(
    `SELECT 1 FROM schedule_run r
       LEFT JOIN job fj ON fj.id = r.job_id
       LEFT JOIN workflow_run wr ON wr.id = r.workflow_run_id
       LEFT JOIN job aj ON aj.id = r.agent_job_id
      WHERE r.schedule_id = $1 AND r.status IN ('queued', 'started')
        AND (fj.status IN ('queued', 'running', 'waiting')
             OR wr.status IN ('running', 'waiting')
             OR aj.status IN ('queued', 'running', 'waiting'))
      LIMIT 1`,
    [scheduleId]
  );
  return rows.length > 0;
}

/** Desfase determinista por franja: reintentos y reinicios eligen el mismo instante. */
export function jitterFor(key: string, jitterSeconds: number): number {
  if (!jitterSeconds) return 0;
  const n = createHash("sha256").update(key).digest().readUInt32BE(0);
  return n % (jitterSeconds * 1000);
}

export const slotKey = (scheduleId: string, slot: Date) => `schedule:${scheduleId}:${slot.toISOString()}`;

async function fireSlot(
  q: Queryable,
  runtime: Runtime,
  schedule: ScheduleRow,
  slot: Date,
  trigger: ScheduleRunRow["trigger"],
  now: Date
): Promise<ScheduleRunRow | null> {
  const key = trigger === "manual" ? `schedule:${schedule.id}:manual:${newId()}` : slotKey(schedule.id, slot);
  const base = Math.max(slot.getTime(), trigger === "cron" ? slot.getTime() : now.getTime());
  const runAt = new Date(base + jitterFor(key, schedule.jitter_seconds));
  const overlapping = schedule.overlap === "skip" && (await hasActiveRun(q, schedule.id));
  const [run] = await q.query<ScheduleRunRow>(
    `INSERT INTO schedule_run (id, schedule_id, org_id, room_id, slot_at, run_at, idempotency_key, trigger, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT DO NOTHING RETURNING *`,
    [newId(), schedule.id, schedule.org_id, schedule.room_id, slot, runAt, key, trigger, overlapping ? "skipped_overlap" : "queued"]
  );
  if (!run) return null;
  let stored = run;
  if (!overlapping) {
    const { job } = await runtime.queue.enqueueTx(q, {
      orgId: schedule.org_id,
      roomId: schedule.room_id,
      kind: SCHEDULE_FIRE_JOB,
      idempotencyKey: key,
      payload: { scheduleRunId: run.id, scheduleId: schedule.id },
      runAt,
      createdBy: { type: schedule.created_by_type, id: schedule.created_by_id }
    });
    [stored] = await q.query<ScheduleRunRow>("UPDATE schedule_run SET job_id = $2, updated_at = now() WHERE id = $1 RETURNING *", [run.id, job.id]) as [ScheduleRunRow];
  }
  await emit(q, {
    orgId: schedule.org_id,
    roomId: schedule.room_id,
    type: ScheduleEvents.triggered,
    payload: { schedule: { id: schedule.id, name: schedule.name, cron: schedule.cron, timezone: schedule.timezone }, run: toRunDto(stored) },
    actor: { type: "system", id: null }
  });
  return stored;
}

/**
 * Procesa una rutina vencida dentro de su transacción (FOR UPDATE SKIP LOCKED): decide la
 * franja, la registra (única por schedule_id + slot_at) y avanza next_run_at. Un reinicio
 * a mitad de camino deshace todo o nada, así que nunca se dispara dos veces.
 */
async function processDue(q: Queryable, runtime: Runtime, scheduleId: string, now: Date, options: SchedulerOptions) {
  const [schedule] = await q.query<ScheduleRow>(
    "SELECT * FROM schedule WHERE id = $1 AND enabled AND next_run_at <= $2 FOR UPDATE SKIP LOCKED",
    [scheduleId, now]
  );
  if (!schedule?.next_run_at) return null;
  let spec;
  try {
    spec = parseCron(schedule.cron);
  } catch {
    await q.query("UPDATE schedule SET enabled = false, next_run_at = NULL, updated_at = now() WHERE id = $1", [schedule.id]);
    return null;
  }
  let latest = new Date(schedule.next_run_at);
  for (let guard = 0; guard < 10_000; guard += 1) {
    const next = nextRun(spec, schedule.timezone, latest);
    if (!next || next > now) break;
    latest = next;
  }
  const late = now.getTime() - latest.getTime() > options.graceMs;
  let run: ScheduleRunRow | null;
  if (!late) {
    run = await fireSlot(q, runtime, schedule, latest, "cron", now);
  } else if (schedule.catch_up === "run_once") {
    run = await fireSlot(q, runtime, schedule, latest, "catch_up", now);
  } else {
    const [skipped] = await q.query<ScheduleRunRow>(
      `INSERT INTO schedule_run (id, schedule_id, org_id, room_id, slot_at, run_at, idempotency_key, trigger, status)
       VALUES ($1, $2, $3, $4, $5, $5, $6, 'catch_up', 'skipped_catch_up') ON CONFLICT DO NOTHING RETURNING *`,
      [newId(), schedule.id, schedule.org_id, schedule.room_id, latest, slotKey(schedule.id, latest)]
    );
    run = skipped ?? null;
  }
  const next = nextRun(spec, schedule.timezone, new Date(Math.max(now.getTime(), latest.getTime())));
  await q.query("UPDATE schedule SET next_run_at = $2, last_slot_at = $3, updated_at = now() WHERE id = $1", [schedule.id, next, latest]);
  return run;
}

/** Un pulso del planificador. Seguro en paralelo entre procesos. */
export async function tick(runtime: Runtime, now = new Date(), options: SchedulerOptions = { graceMs: 5 * 60_000 }) {
  const due = await runtime.db.query<{ id: string }>(
    "SELECT id FROM schedule WHERE enabled AND next_run_at <= $1 ORDER BY next_run_at LIMIT 200",
    [now]
  );
  const runs: ScheduleRunRow[] = [];
  for (const { id } of due) {
    const run = await runtime.db.tx((q) => processDue(q, runtime, id, now, options));
    if (run) runs.push(run);
  }
  if (runs.some((run) => run.status === "queued")) runtime.queue.wake();
  return runs;
}

/** Ejecutar ahora (manual), respetando la política de solapamiento. */
export async function runNow(runtime: Runtime, actor: Actor, roomId: string, scheduleId: string, now = new Date()) {
  const run = await runtime.db.tx(async (q) => {
    const { room, role } = await requireRoomAccess(q, actor, roomId, "write");
    requireEditor(actor, role);
    const schedule = await loadSchedule(q, room.id, scheduleId, true);
    return fireSlot(q, runtime, schedule, new Date(Math.floor(now.getTime() / 1000) * 1000), "manual", now);
  });
  runtime.queue.wake();
  return toRunDto(run!);
}

async function markRun(q: Queryable, runId: string, patch: { status?: ScheduleRunRow["status"]; workflowRunId?: string; agentJobId?: string; error?: unknown }) {
  await q.query(
    `UPDATE schedule_run SET status = coalesce($2, status), workflow_run_id = coalesce($3, workflow_run_id),
            agent_job_id = coalesce($4, agent_job_id), error = coalesce($5::jsonb, error), updated_at = now()
      WHERE id = $1`,
    [runId, patch.status ?? null, patch.workflowRunId ?? null, patch.agentJobId ?? null, patch.error === undefined ? null : json(patch.error)]
  );
}

registerJobHandler(SCHEDULE_FIRE_JOB, {
  async run(ctx) {
    const { runtime, job } = ctx;
    const runId = String(job.payload.scheduleRunId ?? "");
    const [run] = await runtime.db.query<ScheduleRunRow>("SELECT * FROM schedule_run WHERE id = $1", [runId]);
    if (!run) return { skipped: "run_not_found" };
    const [schedule] = await runtime.db.query<ScheduleRow>("SELECT * FROM schedule WHERE id = $1", [run.schedule_id]);
    if (!schedule) return { skipped: "schedule_deleted" };
    const actor: Actor = { orgId: schedule.org_id, principal: { type: schedule.created_by_type, id: schedule.created_by_id } };
    const target = targetOf(schedule);
    const idempotencyKey = `schedule-run:${run.id}`;
    if (target.type === "workflow") {
      const { run: started } = await startRun(runtime, actor, schedule.room_id, target.workflowId, { inputs: target.inputs ?? {}, idempotencyKey });
      await markRun(runtime.db, run.id, { status: "started", workflowRunId: started.id });
      return { workflowRunId: started.id };
    }
    const { job: agentJob } = await requestAgentTask(runtime, actor, schedule.room_id, target.agentId, {
      instruction: target.instruction, model: target.model, idempotencyKey
    });
    await markRun(runtime.db, run.id, { status: "started", agentJobId: agentJob.id });
    runtime.queue.wake();
    return { agentJobId: agentJob.id };
  },
  async onFailed(runtime, job: JobRow, error) {
    const runId = String(job.payload.scheduleRunId ?? "");
    if (isUuid(runId)) await markRun(runtime.db, runId, { status: "failed", error });
  }
});
