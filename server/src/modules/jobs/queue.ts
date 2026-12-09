import { randomUUID } from "node:crypto";
import { z } from "zod";
import { json, type Db, type Queryable } from "../../lib/db.ts";
import { AppError } from "../../lib/errors.ts";
import { newId } from "../../lib/ids.ts";
import { emit } from "../../lib/outbox.ts";
import type { Actor, Principal } from "../../lib/principal.ts";
import type { RuntimeEnv } from "./env.ts";
import { AgentJobEvents } from "./events.ts";
import type { Runtime } from "./runtime.ts";

export const JOBS_CHANNEL = "agora_jobs";

export type JobStatus = "queued" | "running" | "waiting" | "succeeded" | "failed" | "cancelled";

export interface JobRow {
  id: string;
  org_id: string;
  room_id: string | null;
  agent_id: string | null;
  kind: string;
  idempotency_key: string;
  payload: Record<string, unknown>;
  status: JobStatus;
  attempts: number;
  max_attempts: number;
  run_at: Date;
  locked_by: string | null;
  locked_until: Date | null;
  progress: Record<string, unknown> | null;
  result: unknown;
  error: { code: string; message: string } | null;
  created_by_type: "human" | "agent" | null;
  created_by_id: string | null;
  created_at: Date;
  updated_at: Date;
  finished_at: Date | null;
}

export interface JobDto {
  id: string;
  kind: string;
  roomId: string | null;
  agentId: string | null;
  status: JobStatus;
  attempts: number;
  payload: Record<string, unknown>;
  progress: Record<string, unknown> | null;
  error: { code: string; message: string } | null;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
}

export const toJobDto = (row: JobRow): JobDto => ({
  id: row.id,
  kind: row.kind,
  roomId: row.room_id,
  agentId: row.agent_id,
  status: row.status,
  attempts: row.attempts,
  payload: row.payload,
  progress: row.progress,
  error: row.error,
  createdAt: new Date(row.created_at).toISOString(),
  updatedAt: new Date(row.updated_at).toISOString(),
  finishedAt: row.finished_at ? new Date(row.finished_at).toISOString() : null
});

export interface Logger {
  info(obj: unknown, msg?: string): void;
  warn(obj: unknown, msg?: string): void;
  error(obj: unknown, msg?: string): void;
}

export const silentLogger: Logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

/** El trabajo queda en espera (p. ej. aprobación humana) sin consumir reintentos. */
export class JobWait extends Error {
  constructor(
    readonly reason: string,
    readonly detail: Record<string, unknown> = {},
    /** Se evalúa en la misma transacción que pasa el trabajo a "waiting"; false = reencolar ya. */
    readonly stillBlocked?: (q: Queryable) => Promise<boolean>
  ) {
    super(reason);
    this.name = "JobWait";
  }
}

/** Sólo para tests: simula que el proceso murió; el trabajo queda "running" con su lease. */
export class SimulatedCrash extends Error {
  constructor(message = "Caída simulada del worker") {
    super(message);
    this.name = "SimulatedCrash";
  }
}

/** Db que reutiliza una transacción abierta: los servicios que llaman db.tx() quedan dentro de ella. */
export function txDb(db: Pick<Db, "kind" | "listen">, q: Queryable): Db {
  return {
    kind: db.kind,
    query: (text, params) => q.query(text, params),
    exec: (sql) => q.exec(sql),
    tx: (fn) => fn(q),
    listen: (channel, onNotify) => db.listen(channel, onNotify),
    close: async () => undefined
  };
}

export interface EnqueueInput {
  orgId: string;
  kind: string;
  idempotencyKey: string;
  roomId?: string | null;
  agentId?: string | null;
  payload?: Record<string, unknown>;
  maxAttempts?: number;
  runAt?: Date;
  createdBy?: Principal | null;
}

/** Encola dentro de la transacción del llamador. La misma clave devuelve el trabajo existente. */
export async function enqueueTx(q: Queryable, input: EnqueueInput, defaults: { maxAttempts: number } = { maxAttempts: 5 }) {
  const [row] = await q.query<JobRow>(
    `INSERT INTO job (id, org_id, room_id, agent_id, kind, idempotency_key, payload, max_attempts, run_at, created_by_type, created_by_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, coalesce($9::timestamptz, now()), $10, $11)
     ON CONFLICT (org_id, kind, idempotency_key) DO NOTHING
     RETURNING *`,
    [newId(), input.orgId, input.roomId ?? null, input.agentId ?? null, input.kind, input.idempotencyKey, json(input.payload ?? {}),
      input.maxAttempts ?? defaults.maxAttempts, input.runAt ?? null, input.createdBy?.type ?? null, input.createdBy?.id ?? null]
  );
  if (row) {
    await q.query("SELECT pg_notify($1, $2)", [JOBS_CHANNEL, row.id]);
    await jobEvent(q, row, AgentJobEvents.queued);
    return { job: row, created: true };
  }
  const [existing] = await q.query<JobRow>(
    "SELECT * FROM job WHERE org_id = $1 AND kind = $2 AND idempotency_key = $3",
    [input.orgId, input.kind, input.idempotencyKey]
  );
  return { job: existing!, created: false };
}

/** Saca de la espera un trabajo (aprobación decidida). Usar dentro de la transacción de la decisión. */
export async function resumeTx(q: Queryable, jobId: string): Promise<boolean> {
  const rows = await q.query(
    `UPDATE job SET status = 'queued', run_at = now(), dispatched_at = NULL, updated_at = now()
      WHERE id = $1 AND status = 'waiting' RETURNING id`,
    [jobId]
  );
  if (rows.length) await q.query("SELECT pg_notify($1, $2)", [JOBS_CHANNEL, jobId]);
  return rows.length > 0;
}

async function jobEvent(q: Queryable, job: JobRow, type: string, extra: Record<string, unknown> = {}) {
  if (!job.room_id || !job.agent_id) return;
  await emit(q, {
    orgId: job.org_id,
    roomId: job.room_id,
    type,
    payload: { job: toJobDto(job), ...extra },
    actor: { type: "agent", id: job.agent_id }
  });
}

export interface JobContext {
  job: JobRow;
  db: Db;
  queue: JobQueue;
  runtime: Runtime;
  /** Quien encoló el trabajo, si fue una persona o agente. */
  createdBy: Actor | null;
  progress(message: string, data?: Record<string, unknown>): Promise<void>;
  getStep<T>(key: string): Promise<T | undefined>;
  /**
   * Ejecuta fn y guarda su resultado en la misma transacción. Si el paso ya estaba
   * confirmado, devuelve el resultado guardado sin volver a ejecutar.
   */
  commitStep<T>(key: string, fn: (db: Db) => Promise<T>): Promise<T>;
  /** Como commitStep pero sin escrituras: calcula fuera de la transacción y guarda el resultado. */
  memo<T>(key: string, fn: () => Promise<T>): Promise<T>;
}

export interface JobHandler {
  run(ctx: JobContext): Promise<unknown>;
  /** Fallo definitivo (sin más reintentos). */
  onFailed?(runtime: Runtime, job: JobRow, error: { code: string; message: string }): Promise<void>;
}

const handlers = new Map<string, JobHandler>();

export function registerJobHandler(kind: string, handler: JobHandler): void {
  if (handlers.has(kind)) throw new Error(`Ya hay un manejador para trabajos ${kind}.`);
  handlers.set(kind, handler);
}

export interface JobFaults {
  /** Se llama dentro de la transacción del paso, antes del COMMIT. */
  beforeStepCommit?(job: JobRow, key: string): void;
  /** Se llama después del COMMIT del paso. */
  afterStepCommit?(job: JobRow, key: string): void;
}

class StepAlreadyCommitted extends Error {}

const errorInfo = (error: unknown): { code: string; message: string } => {
  if (error instanceof AppError) return { code: error.code, message: error.message };
  if (error instanceof z.ZodError) return { code: "validation_error", message: "Datos inválidos para el trabajo." };
  return { code: "job_error", message: error instanceof Error ? error.message.slice(0, 500) : "Error desconocido" };
};

export interface Transport {
  start(): Promise<void>;
  stop(): Promise<void>;
  wake(): void;
}

export class JobQueue {
  readonly workerId = `w-${randomUUID().slice(0, 8)}`;
  faults: JobFaults = {};
  transport: Transport | undefined;
  /** Lo fija Runtime al construir la cola. */
  runtime!: Runtime;
  private readonly inflight = new Set<Promise<unknown>>();

  constructor(
    readonly db: Db,
    readonly env: RuntimeEnv,
    readonly log: () => Logger = () => silentLogger
  ) {}

  async enqueue(input: EnqueueInput) {
    const result = await this.db.tx((q) => enqueueTx(q, input, { maxAttempts: this.env.maxAttempts }));
    this.wake();
    return result;
  }

  enqueueTx(q: Queryable, input: EnqueueInput) {
    return enqueueTx(q, input, { maxAttempts: this.env.maxAttempts });
  }

  wake(): void {
    this.transport?.wake();
  }

  async get(jobId: string): Promise<JobRow | undefined> {
    const [row] = await this.db.query<JobRow>("SELECT * FROM job WHERE id = $1", [jobId]);
    return row;
  }

  /** Toma un trabajo vencido (o uno "running" con el lease vencido) con FOR UPDATE SKIP LOCKED. */
  async claim(options: { jobId?: string; horizon?: Date } = {}): Promise<JobRow | undefined> {
    return this.db.tx(async (q) => {
      const [row] = await q.query<JobRow>(
        `UPDATE job j SET status = 'running', attempts = j.attempts + 1, locked_by = $1,
                locked_until = now() + $2 * interval '1 millisecond', updated_at = now()
          WHERE j.id = (
            SELECT id FROM job
             WHERE ((status = 'queued' AND run_at <= coalesce($3::timestamptz, now()))
                 OR (status = 'running' AND locked_until < now()))
               AND ($4::uuid IS NULL OR id = $4)
             ORDER BY run_at, created_at
             FOR UPDATE SKIP LOCKED
             LIMIT 1)
          RETURNING j.*`,
        [this.workerId, this.env.leaseMs, options.horizon ?? null, options.jobId ?? null]
      );
      if (row) await jobEvent(q, row, AgentJobEvents.started, { attempt: row.attempts });
      return row;
    });
  }

  /** Procesa un trabajo si hay alguno disponible. Devuelve false si no había. */
  async processNext(options: { jobId?: string; horizon?: Date } = {}): Promise<boolean> {
    const job = await this.claim(options);
    if (!job) return false;
    const run = this.run(job);
    this.inflight.add(run);
    try {
      await run;
    } finally {
      this.inflight.delete(run);
    }
    return true;
  }

  /** Para tests y scripts: procesa hasta vaciar la cola. ignoreDelay adelanta los reintentos programados. */
  async drain(options: { ignoreDelay?: boolean; max?: number } = {}): Promise<number> {
    let count = 0;
    const max = options.max ?? 200;
    const horizon = options.ignoreDelay ? new Date(Date.now() + 365 * 86_400_000) : undefined;
    while (count < max && (await this.processNext({ horizon }))) count += 1;
    return count;
  }

  async idle(): Promise<void> {
    while (this.inflight.size) await Promise.allSettled([...this.inflight]);
  }

  private context(job: JobRow): JobContext {
    const createdBy: Actor | null = job.created_by_type && job.created_by_id
      ? { orgId: job.org_id, principal: { type: job.created_by_type, id: job.created_by_id } }
      : null;
    const getStep = async <T>(key: string): Promise<T | undefined> => {
      const [row] = await this.db.query<{ result: { value: T } }>(
        "SELECT result FROM job_step_result WHERE job_id = $1 AND step_key = $2",
        [job.id, key]
      );
      return row ? row.result.value : undefined;
    };
    const commitStep = async <T>(key: string, fn: (db: Db) => Promise<T>): Promise<T> => {
      const prior = await this.db.query<{ result: { value: T } }>(
        "SELECT result FROM job_step_result WHERE job_id = $1 AND step_key = $2",
        [job.id, key]
      );
      if (prior[0]) return prior[0].result.value;
      try {
        const value = await this.db.tx(async (q) => {
          const result = await fn(txDb(this.db, q));
          const stored = result === undefined ? null : (JSON.parse(JSON.stringify(result)) as T);
          const inserted = await q.query(
            `INSERT INTO job_step_result (job_id, step_key, result) VALUES ($1, $2, $3::jsonb)
             ON CONFLICT DO NOTHING RETURNING 1`,
            [job.id, key, json({ value: stored })]
          );
          if (!inserted.length) throw new StepAlreadyCommitted();
          this.faults.beforeStepCommit?.(job, key);
          return stored as T;
        });
        this.faults.afterStepCommit?.(job, key);
        return value;
      } catch (error) {
        if (error instanceof StepAlreadyCommitted) return (await getStep<T>(key)) as T;
        throw error;
      }
    };
    return {
      job,
      db: this.db,
      queue: this,
      runtime: this.runtime,
      createdBy,
      getStep,
      commitStep,
      memo: async <T>(key: string, fn: () => Promise<T>) => {
        const prior = await getStep<T>(key);
        if (prior !== undefined) return prior;
        const value = await fn();
        return commitStep(key, async () => value);
      },
      progress: async (message, data = {}) => {
        await this.db.tx(async (q) => {
          const [row] = await q.query<JobRow>(
            `UPDATE job SET progress = $2::jsonb, locked_until = now() + $3 * interval '1 millisecond', updated_at = now()
              WHERE id = $1 RETURNING *`,
            [job.id, json({ message, ...data }), this.env.leaseMs]
          );
          if (row) await jobEvent(q, row, AgentJobEvents.progress);
        });
      }
    };
  }

  private async run(job: JobRow): Promise<void> {
    const handler = handlers.get(job.kind);
    try {
      if (!handler) throw new AppError(500, "unknown_job_kind", `No hay manejador para ${job.kind}.`);
      const result = await handler.run(this.context(job));
      await this.db.tx(async (q) => {
        const [row] = await q.query<JobRow>(
          `UPDATE job SET status = 'succeeded', result = $2::jsonb, error = NULL, locked_by = NULL, locked_until = NULL,
                  finished_at = now(), updated_at = now()
            WHERE id = $1 AND status = 'running' AND locked_by = $3 RETURNING *`,
          [job.id, json(result ?? null), this.workerId]
        );
        if (row) await jobEvent(q, row, AgentJobEvents.finished, { result: result ?? null });
      });
    } catch (error) {
      if (error instanceof SimulatedCrash) return;
      if (error instanceof JobWait) {
        await this.markWaiting(job, error);
        return;
      }
      await this.markFailure(job, handler, error);
    }
  }

  private async markWaiting(job: JobRow, wait: JobWait) {
    let requeue = false;
    await this.db.tx(async (q) => {
      const [locked] = await q.query<JobRow>("SELECT * FROM job WHERE id = $1 FOR UPDATE", [job.id]);
      if (!locked || locked.status !== "running" || locked.locked_by !== this.workerId) return;
      requeue = wait.stillBlocked ? !(await wait.stillBlocked(q)) : false;
      const [row] = await q.query<JobRow>(
        `UPDATE job SET status = $2, attempts = greatest(attempts - 1, 0), progress = $3::jsonb,
                locked_by = NULL, locked_until = NULL, dispatched_at = NULL, run_at = now(), updated_at = now()
          WHERE id = $1 RETURNING *`,
        [job.id, requeue ? "queued" : "waiting", json({ message: wait.reason, waiting: !requeue, ...wait.detail })]
      );
      if (row && !requeue) await jobEvent(q, row, AgentJobEvents.progress);
    });
    if (requeue) this.wake();
  }

  private async markFailure(job: JobRow, handler: JobHandler | undefined, error: unknown) {
    const info = errorInfo(error);
    const permanent = (error instanceof AppError && error.statusCode < 500) || error instanceof z.ZodError
      || job.attempts >= job.max_attempts || !handler;
    if (!permanent) this.log().warn({ err: error, jobId: job.id, kind: job.kind }, "Trabajo fallido, se reintenta");
    else this.log().error({ err: error, jobId: job.id, kind: job.kind }, "Trabajo fallido definitivamente");
    const retryAfter = error instanceof AppError ? Number((error.details as { retryAfterMs?: unknown } | undefined)?.retryAfterMs ?? 0) : 0;
    const delay = Math.min(Math.max(this.env.backoffMs * 2 ** Math.max(job.attempts - 1, 0), retryAfter || 0), 10 * 60_000);
    let failedRow: JobRow | undefined;
    await this.db.tx(async (q) => {
      const [row] = await q.query<JobRow>(
        permanent
          ? `UPDATE job SET status = 'failed', error = $2::jsonb, locked_by = NULL, locked_until = NULL,
                    finished_at = now(), updated_at = now()
              WHERE id = $1 AND status = 'running' AND locked_by = $3 RETURNING *`
          : `UPDATE job SET status = 'queued', error = $2::jsonb, locked_by = NULL, locked_until = NULL, dispatched_at = NULL,
                    run_at = now() + $4 * interval '1 millisecond', updated_at = now()
              WHERE id = $1 AND status = 'running' AND locked_by = $3 RETURNING *`,
        permanent ? [job.id, json(info), this.workerId] : [job.id, json(info), this.workerId, delay]
      );
      if (!row) return;
      if (permanent) {
        failedRow = row;
        await jobEvent(q, row, AgentJobEvents.failed, { error: info });
      } else {
        await jobEvent(q, row, AgentJobEvents.progress, { retrying: true, nextRunAt: new Date(Date.now() + delay).toISOString() });
      }
    });
    if (failedRow && handler?.onFailed) {
      await handler.onFailed(this.runtime, failedRow, info).catch((hookError) =>
        this.log().error({ err: hookError, jobId: job.id }, "Falló el aviso de trabajo fallido")
      );
    }
  }
}
