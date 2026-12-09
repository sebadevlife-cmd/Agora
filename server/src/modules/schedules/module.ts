import { z } from "zod";
import { actorOf } from "../../lib/auth.ts";
import { badRequest } from "../../lib/errors.ts";
import { defineModule } from "../../lib/module.ts";
import { pruneOutbox } from "../../lib/outbox.ts";
import { registerPackSeed } from "../packs/seed.ts";
import { runtimeOf, type Runtime } from "../jobs/runtime.ts";
import { CronError, isValidTimeZone, parseCron, upcoming } from "./cron.ts";
import { seedLegacyRoutines } from "./seed.ts";
import * as service from "./service.ts";

const flag = z.enum(["true", "false", "1", "0"]).transform((value) => value === "true" || value === "1");
const envSchema = z.object({
  SCHEDULER_ENABLED: flag.optional(),
  SCHEDULER_TICK_MS: z.coerce.number().int().min(1000).default(15_000),
  SCHEDULER_GRACE_SECONDS: z.coerce.number().int().min(0).default(300),
  MAINTENANCE_INTERVAL_MS: z.coerce.number().int().min(60_000).default(3_600_000)
});

type Maintenance = (runtime: Runtime) => Promise<void>;
const maintenance = new Map<string, Maintenance>();
const pulses: Maintenance[] = [];

/** Trabajo corto en cada pulso del planificador (bandeja always-on, temporizadores). */
export function registerPulse(task: Maintenance): void {
  pulses.push(task);
}

/** Tareas internas periódicas (poda del outbox, retención de transcripciones...). */
export function registerMaintenance(name: string, task: Maintenance): void {
  maintenance.set(name, task);
}

registerMaintenance("outbox.prune", async (runtime) => {
  await pruneOutbox(runtime.db, new Date(Date.now() - runtime.ctx.config.outboxRetentionHours * 3_600_000));
});

registerPackSeed("schedules", async (db, seed) => {
  if (seed.samples !== false) await seedLegacyRoutines(db, seed);
});

const roomParams = z.object({ roomId: z.string() });
const scheduleParams = roomParams.extend({ scheduleId: z.string() });
const historyQuery = z.object({ limit: z.coerce.number().int().min(1).max(200).default(20) });
const previewQuery = z.object({ cron: z.string().max(120), timezone: z.string().max(64).default(service.DEFAULT_TIMEZONE), count: z.coerce.number().int().min(1).max(20).default(5) });

/** Pulso del planificador: intervalo en proceso o, con REDIS_URL, un job scheduler repetible de BullMQ. */
class SchedulerLoop {
  private timer: NodeJS.Timeout | undefined;
  private maintenanceTimer: NodeJS.Timeout | undefined;
  private bull: { close(): Promise<void> }[] = [];
  private running = false;

  constructor(private readonly runtime: Runtime, private readonly env: z.infer<typeof envSchema>) {}

  private async pulse() {
    if (this.running) return;
    this.running = true;
    try {
      const now = new Date();
      await service.tick(this.runtime, now, { graceMs: this.env.SCHEDULER_GRACE_SECONDS * 1000 });
      for (const task of pulses) await task(this.runtime);
    } catch (error) {
      this.runtime.log.error({ err: error }, "Falló el pulso del planificador de rutinas");
    } finally {
      this.running = false;
    }
  }

  private async housekeeping() {
    for (const [name, task] of maintenance) {
      await task(this.runtime).catch((error) => this.runtime.log.error({ err: error, task: name }, "Falló una tarea de mantenimiento"));
    }
  }

  async start() {
    if (this.runtime.env.redisUrl) {
      try {
        const { Queue, Worker } = await import("bullmq");
        const connection = { url: this.runtime.env.redisUrl, maxRetriesPerRequest: null };
        const queue = new Queue("agora-scheduler", { connection });
        await queue.upsertJobScheduler("tick", { every: this.env.SCHEDULER_TICK_MS }, { name: "tick" });
        const worker = new Worker("agora-scheduler", () => this.pulse(), { connection, concurrency: 1 });
        this.bull.push(worker, queue);
      } catch (error) {
        this.runtime.log.warn({ err: error }, "No se pudo usar BullMQ para el planificador; sigo con intervalo");
      }
    }
    if (!this.bull.length) {
      this.timer = setInterval(() => void this.pulse(), this.env.SCHEDULER_TICK_MS);
      this.timer.unref();
    }
    this.maintenanceTimer = setInterval(() => void this.housekeeping(), this.env.MAINTENANCE_INTERVAL_MS);
    this.maintenanceTimer.unref();
    void this.pulse();
  }

  async stop() {
    clearInterval(this.timer);
    clearInterval(this.maintenanceTimer);
    for (const item of this.bull.splice(0)) await item.close().catch(() => undefined);
    while (this.running) await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

export default defineModule({
  name: "schedules",
  order: 150,
  routes(api, ctx) {
    const runtime = runtimeOf(ctx);
    const { db } = ctx;
    const env = envSchema.parse(Object.fromEntries(Object.entries(process.env).filter(([, value]) => value !== "")));
    const loop = new SchedulerLoop(runtime, env);
    runtime.onStart(async (rt) => {
      if (env.SCHEDULER_ENABLED ?? rt.env.autorun) await loop.start();
    });
    runtime.onStop(() => loop.stop());

    api.get("/schedules", async (request) => ({ schedules: await service.listOrgSchedules(db, actorOf(request)) }));

    api.get("/schedules/preview", async (request) => {
      const query = previewQuery.parse(request.query);
      if (!isValidTimeZone(query.timezone)) throw badRequest("invalid_timezone", `La zona horaria «${query.timezone}» no existe.`);
      try {
        const runs = upcoming(parseCron(query.cron), query.timezone, new Date(), query.count);
        return { cron: query.cron, timezone: query.timezone, upcoming: runs.map((date) => date.toISOString()) };
      } catch (error) {
        if (error instanceof CronError) throw badRequest("invalid_cron", `La expresión cron no es válida: ${error.message}`);
        throw error;
      }
    });

    api.get("/rooms/:roomId/schedules", async (request) => {
      const { roomId } = roomParams.parse(request.params);
      return { schedules: await service.listRoomSchedules(db, actorOf(request), roomId) };
    });

    api.post("/rooms/:roomId/schedules", async (request, reply) => {
      const { roomId } = roomParams.parse(request.params);
      const schedule = await service.createSchedule(db, actorOf(request), roomId, service.scheduleInputSchema.parse(request.body ?? {}));
      return reply.status(201).send({ schedule });
    });

    api.get("/rooms/:roomId/schedules/:scheduleId", async (request) => {
      const { roomId, scheduleId } = scheduleParams.parse(request.params);
      return { schedule: await service.getSchedule(db, actorOf(request), roomId, scheduleId) };
    });

    for (const method of ["patch", "put"] as const) {
      api[method]("/rooms/:roomId/schedules/:scheduleId", async (request) => {
        const { roomId, scheduleId } = scheduleParams.parse(request.params);
        return { schedule: await service.updateSchedule(db, actorOf(request), roomId, scheduleId, service.schedulePatchSchema.parse(request.body ?? {})) };
      });
    }

    api.delete("/rooms/:roomId/schedules/:scheduleId", async (request, reply) => {
      const { roomId, scheduleId } = scheduleParams.parse(request.params);
      await service.deleteSchedule(db, actorOf(request), roomId, scheduleId);
      return reply.status(204).send();
    });

    api.post("/rooms/:roomId/schedules/:scheduleId/pause", async (request) => {
      const { roomId, scheduleId } = scheduleParams.parse(request.params);
      return { schedule: await service.updateSchedule(db, actorOf(request), roomId, scheduleId, { enabled: false }) };
    });

    api.post("/rooms/:roomId/schedules/:scheduleId/resume", async (request) => {
      const { roomId, scheduleId } = scheduleParams.parse(request.params);
      return { schedule: await service.updateSchedule(db, actorOf(request), roomId, scheduleId, { enabled: true }) };
    });

    api.post("/rooms/:roomId/schedules/:scheduleId/run", async (request, reply) => {
      const { roomId, scheduleId } = scheduleParams.parse(request.params);
      return reply.status(202).send({ run: await service.runNow(runtime, actorOf(request), roomId, scheduleId) });
    });

    api.get("/rooms/:roomId/schedules/:scheduleId/runs", async (request) => {
      const { roomId, scheduleId } = scheduleParams.parse(request.params);
      const { limit } = historyQuery.parse(request.query);
      return { runs: await service.listRuns(db, actorOf(request), roomId, scheduleId, limit) };
    });
  }
});
