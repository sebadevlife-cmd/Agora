import type { Db } from "../../lib/db.ts";
import type { RuntimeEnv } from "./env.ts";
import { JOBS_CHANNEL, type JobQueue, type Logger, type Transport } from "./queue.ts";

/** Worker en proceso: LISTEN agora_jobs + sondeo, N bucles que toman trabajos con SKIP LOCKED. */
export class PollingTransport implements Transport {
  private timer: NodeJS.Timeout | undefined;
  private unlisten: (() => Promise<void>) | undefined;
  private loops = 0;
  private pending = false;
  private stopped = true;
  private readonly running = new Set<Promise<void>>();

  constructor(
    private readonly db: Db,
    private readonly queue: JobQueue,
    private readonly env: RuntimeEnv,
    private readonly log: () => Logger
  ) {}

  async start(): Promise<void> {
    this.stopped = false;
    try {
      this.unlisten = await this.db.listen(JOBS_CHANNEL, () => this.wake());
    } catch (error) {
      this.log().warn({ err: error }, "No se pudo escuchar agora_jobs; sigo con sondeo");
    }
    this.timer = setInterval(() => this.wake(), this.env.pollMs);
    this.timer.unref();
    this.wake();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearInterval(this.timer);
    await this.unlisten?.().catch(() => undefined);
    await Promise.allSettled([...this.running]);
  }

  wake(): void {
    if (this.stopped) return;
    if (this.loops >= this.env.concurrency) {
      this.pending = true;
      return;
    }
    this.loops += 1;
    const loop = this.loop().finally(() => {
      this.loops -= 1;
      this.running.delete(loop);
      if (this.pending && !this.stopped) {
        this.pending = false;
        this.wake();
      }
    });
    this.running.add(loop);
  }

  private async loop(): Promise<void> {
    try {
      while (!this.stopped && (await this.queue.processNext())) {
        // sigue mientras haya trabajos
      }
    } catch (error) {
      if (!this.stopped) this.log().error({ err: error }, "Fallo en el worker de trabajos");
    }
  }
}

/**
 * Con REDIS_URL: BullMQ reparte los ids entre procesos. Postgres sigue siendo la fuente
 * de verdad (estado, idempotencia, reintentos); el "pump" publica en BullMQ los trabajos
 * vencidos y el worker los toma con el mismo claim que el modo en proceso.
 */
export class BullTransport implements Transport {
  private queueClient: { add(name: string, data: unknown, opts: unknown): Promise<unknown>; close(): Promise<void> } | undefined;
  private worker: { close(): Promise<void> } | undefined;
  private timer: NodeJS.Timeout | undefined;
  private unlisten: (() => Promise<void>) | undefined;
  private pumping = false;
  private stopped = true;

  constructor(
    private readonly db: Db,
    private readonly queue: JobQueue,
    private readonly env: RuntimeEnv,
    private readonly log: () => Logger
  ) {}

  async start(): Promise<void> {
    const { Queue, Worker } = await import("bullmq");
    const connection = { url: this.env.redisUrl!, maxRetriesPerRequest: null };
    this.stopped = false;
    this.queueClient = new Queue("agora-jobs", { connection });
    this.worker = new Worker(
      "agora-jobs",
      async (bullJob) => {
        await this.queue.processNext({ jobId: (bullJob.data as { jobId: string }).jobId });
      },
      { connection, concurrency: this.env.concurrency }
    );
    try {
      this.unlisten = await this.db.listen(JOBS_CHANNEL, () => this.wake());
    } catch (error) {
      this.log().warn({ err: error }, "No se pudo escuchar agora_jobs; sigo con sondeo");
    }
    this.timer = setInterval(() => this.wake(), Math.max(this.env.pollMs, 1000));
    this.timer.unref();
    this.wake();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearInterval(this.timer);
    await this.unlisten?.().catch(() => undefined);
    await this.worker?.close();
    await this.queueClient?.close();
  }

  wake(): void {
    if (this.stopped || this.pumping) return;
    this.pumping = true;
    void this.pump()
      .catch((error) => this.log().error({ err: error }, "Fallo al publicar trabajos en BullMQ"))
      .finally(() => {
        this.pumping = false;
      });
  }

  private async pump(): Promise<void> {
    const due = await this.db.query<{ id: string; attempts: number }>(
      `UPDATE job SET dispatched_at = now()
        WHERE id IN (
          SELECT id FROM job
           WHERE ((status = 'queued' AND run_at <= now()) OR (status = 'running' AND locked_until < now()))
             AND (dispatched_at IS NULL OR dispatched_at < now() - $1 * interval '1 millisecond')
           ORDER BY run_at LIMIT 100)
        RETURNING id, attempts`,
      [this.env.leaseMs]
    );
    for (const job of due) {
      await this.queueClient!.add("run", { jobId: job.id }, {
        jobId: `${job.id}-${job.attempts}-${Date.now()}`,
        removeOnComplete: true,
        removeOnFail: true
      });
    }
  }
}
