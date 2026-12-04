import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from "fastify";
import { buildApp } from "../src/app.ts";
import { loadConfig, type Config } from "../src/lib/config.ts";
import { createPgDb, createPgliteDb, type Db } from "../src/lib/db.ts";
import { migrate } from "../src/lib/migrate.ts";
import type { Actor } from "../src/lib/principal.ts";
import { seedDemo, type SeedResult } from "../src/seed/demo.ts";

export const TEST_PASSWORD = "clave-de-prueba-123";

export interface TestContext {
  app: FastifyInstance;
  db: Db;
  config: Config;
  seed: SeedResult;
  login(who: string): Promise<string>;
  as(cookie: string): ApiClient;
  actor(who: string): Actor;
  close(): Promise<void>;
}

export interface ApiClient {
  get(url: string): Promise<LightMyRequestResponse>;
  post(url: string, payload?: unknown, headers?: Record<string, string>): Promise<LightMyRequestResponse>;
  delete(url: string): Promise<LightMyRequestResponse>;
}

/**
 * Base nueva por archivo de test: PGlite en memoria, o TEST_DATABASE_URL (Postgres real,
 * se reinicia el esquema public) si está definida.
 */
export async function createTestContext(overrides: Partial<Config> = {}): Promise<TestContext> {
  const url = process.env.TEST_DATABASE_URL;
  const db = url ? createPgDb(url) : await createPgliteDb("memory://");
  if (url) await db.exec("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await migrate(db);
  const seed = await seedDemo(db, { password: TEST_PASSWORD, samples: true });
  if (!seed.created) throw new Error("La base de prueba no estaba vacía.");
  const config = loadConfig(
    { NODE_ENV: "test" },
    { pgliteDir: "memory://", outboxPollMs: 50, sseHeartbeatMs: 60_000, ...overrides }
  );
  const app = await buildApp({ config, db });
  await app.ready();

  const as = (cookie: string): ApiClient => {
    const send = (options: InjectOptions) =>
      app.inject({ ...options, url: `/api/v1${options.url}`, headers: { cookie, ...(options.headers ?? {}) } });
    return {
      get: (url) => send({ method: "GET", url }),
      post: (url, payload = {}, headers = {}) => send({ method: "POST", url, payload: payload as object, headers }),
      delete: (url) => send({ method: "DELETE", url })
    };
  };

  return {
    app,
    db,
    config,
    seed,
    as,
    async login(who) {
      const res = await app.inject({ method: "POST", url: "/api/v1/auth/dev-login", payload: { email: seed.emails[who] } });
      const cookie = res.cookies.find((c) => c.name === "agora_session");
      if (res.statusCode !== 200 || !cookie) throw new Error(`No se pudo iniciar sesión como ${who}: ${res.body}`);
      return `agora_session=${cookie.value}`;
    },
    actor(who) {
      const orgId = who === "ana" || who === "bruno" ? seed.otherOrgId : seed.orgId;
      return seed.users[who]
        ? { orgId, principal: { type: "human", id: seed.users[who]! } }
        : { orgId, principal: { type: "agent", id: seed.agents[who]! } };
    },
    async close() {
      await app.close();
      await db.close();
    }
  };
}

// --- Cliente SSE mínimo para tests ------------------------------------------

export interface SseEvent {
  id?: string;
  event: string;
  data: any;
}

export interface SseStream {
  status: number;
  next(timeoutMs?: number): Promise<SseEvent>;
  /** Falla si llega algún evento dentro de la ventana. */
  expectSilence(ms: number): Promise<void>;
  ended: Promise<void>;
  close(): void;
}

export async function openSse(baseUrl: string, path: string, cookie: string, lastEventId?: string): Promise<SseStream> {
  const controller = new AbortController();
  const res = await fetch(`${baseUrl}/api/v1${path}`, {
    headers: { cookie, accept: "text/event-stream", ...(lastEventId !== undefined ? { "last-event-id": lastEventId } : {}) },
    signal: controller.signal
  });
  const queue: SseEvent[] = [];
  let wake: (() => void) | undefined;
  let finished = false;
  let resolveEnded!: () => void;
  const ended = new Promise<void>((resolve) => (resolveEnded = resolve));

  const parse = (block: string) => {
    let id: string | undefined;
    let event = "message";
    const data: string[] = [];
    for (const line of block.split("\n")) {
      if (line.startsWith(":")) continue;
      const [field, ...rest] = line.split(":");
      const value = rest.join(":").replace(/^ /, "");
      if (field === "id") id = value;
      else if (field === "event") event = value;
      else if (field === "data") data.push(value);
    }
    if (data.length) queue.push({ id, event, data: JSON.parse(data.join("\n")) });
  };

  if (res.status === 200 && res.body) {
    void (async () => {
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let index: number;
          while ((index = buffer.indexOf("\n\n")) >= 0) {
            parse(buffer.slice(0, index));
            buffer = buffer.slice(index + 2);
          }
          wake?.();
        }
      } catch {
        // abortado
      } finally {
        finished = true;
        resolveEnded();
        wake?.();
      }
    })();
  } else {
    finished = true;
    resolveEnded();
  }

  return {
    status: res.status,
    ended,
    async next(timeoutMs = 5000) {
      const deadline = Date.now() + timeoutMs;
      while (!queue.length) {
        if (finished) throw new Error("El stream SSE terminó sin más eventos.");
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error("Tiempo de espera agotado esperando un evento SSE.");
        await new Promise<void>((resolve) => {
          wake = resolve;
          setTimeout(resolve, remaining);
        });
      }
      return queue.shift()!;
    },
    async expectSilence(ms) {
      await new Promise((resolve) => setTimeout(resolve, ms));
      if (queue.length) throw new Error(`Se esperaba silencio y llegó ${queue[0]!.event}.`);
    },
    close: () => controller.abort()
  };
}
