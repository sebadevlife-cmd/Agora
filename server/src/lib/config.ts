import { existsSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

export const serverRoot = fileURLToPath(new URL("../../", import.meta.url));

const flag = z
  .enum(["true", "false", "1", "0"])
  .transform((value) => value === "true" || value === "1");

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  HOST: z.string().default("127.0.0.1"),
  PORT: z.coerce.number().int().min(0).max(65535).default(4300),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  DATABASE_URL: z.string().url().optional(),
  PGLITE_DIR: z.string().default(".data/pglite"),
  DEV_LOGIN: flag.optional(),
  COOKIE_SECURE: flag.optional(),
  SESSION_TTL_HOURS: z.coerce.number().positive().default(24 * 14),
  SSE_HEARTBEAT_MS: z.coerce.number().int().positive().default(15_000),
  SSE_MAX_REPLAY: z.coerce.number().int().positive().default(1000),
  OUTBOX_POLL_MS: z.coerce.number().int().positive().default(1000),
  OUTBOX_RETENTION_HOURS: z.coerce.number().positive().default(72)
});

export interface Config {
  env: "development" | "test" | "production";
  host: string;
  port: number;
  logLevel: string;
  databaseUrl: string | undefined;
  /** Directorio de PGlite o "memory://" cuando no hay DATABASE_URL. */
  pgliteDir: string;
  devLogin: boolean;
  cookieSecure: boolean;
  sessionTtlHours: number;
  sseHeartbeatMs: number;
  sseMaxReplay: number;
  outboxPollMs: number;
  outboxRetentionHours: number;
}

/** Carga server/.env si existe (sin pisar variables ya definidas). */
export function loadDotEnv(): void {
  const file = resolve(serverRoot, ".env");
  if (existsSync(file)) process.loadEnvFile(file);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, overrides: Partial<Config> = {}): Config {
  const parsed = envSchema.parse(Object.fromEntries(Object.entries(env).filter(([, value]) => value !== "")));
  const production = parsed.NODE_ENV === "production";
  const pgliteDir = parsed.PGLITE_DIR.startsWith("memory://") || isAbsolute(parsed.PGLITE_DIR)
    ? parsed.PGLITE_DIR
    : resolve(serverRoot, parsed.PGLITE_DIR);
  const config: Config = {
    env: parsed.NODE_ENV,
    host: parsed.HOST,
    port: parsed.PORT,
    logLevel: parsed.LOG_LEVEL,
    databaseUrl: parsed.DATABASE_URL,
    pgliteDir,
    devLogin: !production && (parsed.DEV_LOGIN ?? true),
    cookieSecure: parsed.COOKIE_SECURE ?? production,
    sessionTtlHours: parsed.SESSION_TTL_HOURS,
    sseHeartbeatMs: parsed.SSE_HEARTBEAT_MS,
    sseMaxReplay: parsed.SSE_MAX_REPLAY,
    outboxPollMs: parsed.OUTBOX_POLL_MS,
    outboxRetentionHours: parsed.OUTBOX_RETENTION_HOURS,
    ...overrides
  };
  if (config.env === "production") config.devLogin = false;
  return config;
}
