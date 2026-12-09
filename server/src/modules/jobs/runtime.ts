import type { Db } from "../../lib/db.ts";
import type { ModuleContext } from "../../lib/module.ts";
import { loadRuntimeEnv, type RuntimeEnv } from "./env.ts";
import { JobQueue, silentLogger, type Logger } from "./queue.ts";
import { BullTransport, PollingTransport } from "./transports.ts";

type Hook = (runtime: Runtime) => void | Promise<void>;

/**
 * Estado del runtime por instancia de la app (una por buildApp): cola de trabajos,
 * variables de entorno y ganchos de arranque/parada que aportan los módulos.
 */
export class Runtime {
  readonly env: RuntimeEnv;
  readonly db: Db;
  readonly queue: JobQueue;
  log: Logger = silentLogger;
  private readonly startHooks: Hook[] = [];
  private readonly stopHooks: Hook[] = [];
  private started = false;

  constructor(readonly ctx: ModuleContext, env?: RuntimeEnv) {
    this.env = env ?? loadRuntimeEnv(ctx.config);
    this.db = ctx.db;
    this.queue = new JobQueue(ctx.db, this.env, () => this.log);
    this.queue.runtime = this;
  }

  onStart(hook: Hook): void {
    this.startHooks.push(hook);
  }

  onStop(hook: Hook): void {
    this.stopHooks.push(hook);
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    if (this.env.autorun) {
      this.queue.transport = this.env.redisUrl
        ? new BullTransport(this.db, this.queue, this.env, () => this.log)
        : new PollingTransport(this.db, this.queue, this.env, () => this.log);
      await this.queue.transport.start();
    }
    for (const hook of this.startHooks) await hook(this);
  }

  async stop(): Promise<void> {
    if (!this.started) return;
    this.started = false;
    for (const hook of [...this.stopHooks].reverse()) await hook(this);
    await this.queue.transport?.stop();
    this.queue.transport = undefined;
    await this.queue.idle();
  }
}

const runtimes = new WeakMap<ModuleContext, Runtime>();

export function runtimeOf(ctx: ModuleContext): Runtime {
  let runtime = runtimes.get(ctx);
  if (!runtime) {
    runtime = new Runtime(ctx);
    runtimes.set(ctx, runtime);
  }
  return runtime;
}
