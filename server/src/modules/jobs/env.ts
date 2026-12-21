import { z } from "zod";
import type { Config } from "../../lib/config.ts";

const flag = z.enum(["true", "false", "1", "0"]).transform((value) => value === "true" || value === "1");
const list = z.string().transform((value) => value.split(",").map((item) => item.trim().toLowerCase()).filter(Boolean));

const schema = z.object({
  REDIS_URL: z.string().url().optional(),
  JOBS_POLL_MS: z.coerce.number().int().positive().default(500),
  JOBS_CONCURRENCY: z.coerce.number().int().min(1).max(32).default(2),
  JOBS_LEASE_MS: z.coerce.number().int().positive().default(5 * 60_000),
  JOBS_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(20).default(5),
  JOBS_BACKOFF_MS: z.coerce.number().int().positive().default(2000),
  AGENTS_AUTORUN: flag.optional(),
  DIRECTOR_PILOT_ROOM_ID: z.string().uuid().optional(),
  DIRECTOR_PILOT_MODE: z.enum(["classic", "skills", "adaptive"]).default("classic"),
  AGENT_DEFAULT_MODEL: z.string().optional(),
  AGENT_MAX_TURNS: z.coerce.number().int().min(1).max(12).default(4),
  PII_PSEUDONYMIZE: flag.default(true),
  OPENAI_API_KEY: z.string().optional(),
  OPENAI_BASE_URL: z.string().url().default("https://api.openai.com/v1"),
  OPENAI_MODEL: z.string().default("gpt-4.1-mini"),
  ANTHROPIC_API_KEY: z.string().optional(),
  ANTHROPIC_BASE_URL: z.string().url().default("https://api.anthropic.com"),
  ANTHROPIC_MODEL: z.string().default("claude-sonnet-4-5"),
  MODEL_TIMEOUT_MS: z.coerce.number().int().positive().default(60_000),
  VAULT_MASTER_KEY: z.string().optional(),
  HTTP_FETCH_ALLOWLIST: list.default([]),
  AGENT_STREAMING: flag.default(true),
  AGENT_STREAM_THROTTLE_MS: z.coerce.number().int().min(0).default(400),
  LOCAL_LLM_HOSTS: list.default([])
});

/** Variables de arranque de proveedores de modelos (<P>_API_KEY, <P>_BASE_URL, AWS_*...). Nunca se exponen. */
const PROVIDER_ENV = /^SUBQ_(ENABLED|SNAP_MODE)$|_(API_KEY|BASE_URL|MODEL|EMBEDDING_MODEL|ENDPOINT|API_VERSION|REGION|PROJECT|LOCATION)$|^AWS_|^GOOGLE_API_KEY$|^GOOGLE_APPLICATION_CREDENTIALS_JSON$|^VERTEX_ACCESS_TOKEN$/;

/** Variables del runtime de agentes, tools, jobs y workflows (fase 1). */
export interface RuntimeEnv {
  production: boolean;
  redisUrl: string | undefined;
  pollMs: number;
  concurrency: number;
  leaseMs: number;
  maxAttempts: number;
  backoffMs: number;
  /** Arranca el worker y el disparador de mensajes. Por defecto apagado en tests. */
  autorun: boolean;
  directorPilot?: { roomId: string; mode: "skills" | "adaptive" };
  defaultModel: string;
  maxTurns: number;
  pseudonymize: boolean;
  openai: { apiKey: string | undefined; baseUrl: string; model: string };
  anthropic: { apiKey: string | undefined; baseUrl: string; model: string };
  modelTimeoutMs: number;
  vaultMasterKey: string | undefined;
  httpFetchAllowlist: string[];
  /** Respuestas en streaming con deltas en agent.job_progress. */
  streaming: boolean;
  streamThrottleMs: number;
  /** host:puerto extra para "Detectar modelos locales". */
  localLlmHosts: string[];
  providerEnv: Record<string, string>;
}

export function loadRuntimeEnv(config: Pick<Config, "env">, env: NodeJS.ProcessEnv = process.env): RuntimeEnv {
  const parsed = schema.parse(Object.fromEntries(Object.entries(env).filter(([, value]) => value !== "")));
  return {
    production: config.env === "production",
    redisUrl: parsed.REDIS_URL,
    pollMs: parsed.JOBS_POLL_MS,
    concurrency: parsed.JOBS_CONCURRENCY,
    leaseMs: parsed.JOBS_LEASE_MS,
    maxAttempts: parsed.JOBS_MAX_ATTEMPTS,
    backoffMs: parsed.JOBS_BACKOFF_MS,
    ...(parsed.DIRECTOR_PILOT_ROOM_ID && parsed.DIRECTOR_PILOT_MODE !== "classic"
      ? { directorPilot: { roomId: parsed.DIRECTOR_PILOT_ROOM_ID, mode: parsed.DIRECTOR_PILOT_MODE } } : {}),
    autorun: parsed.AGENTS_AUTORUN ?? config.env !== "test",
    defaultModel: parsed.AGENT_DEFAULT_MODEL ?? (config.env === "test" ? "rules" : "auto"),
    maxTurns: parsed.AGENT_MAX_TURNS,
    pseudonymize: parsed.PII_PSEUDONYMIZE,
    openai: { apiKey: parsed.OPENAI_API_KEY, baseUrl: parsed.OPENAI_BASE_URL, model: parsed.OPENAI_MODEL },
    anthropic: { apiKey: parsed.ANTHROPIC_API_KEY, baseUrl: parsed.ANTHROPIC_BASE_URL, model: parsed.ANTHROPIC_MODEL },
    modelTimeoutMs: parsed.MODEL_TIMEOUT_MS,
    vaultMasterKey: parsed.VAULT_MASTER_KEY,
    httpFetchAllowlist: parsed.HTTP_FETCH_ALLOWLIST,
    streaming: parsed.AGENT_STREAMING,
    streamThrottleMs: parsed.AGENT_STREAM_THROTTLE_MS,
    localLlmHosts: parsed.LOCAL_LLM_HOSTS,
    providerEnv: Object.fromEntries(Object.entries(env).filter(([key, value]) => value && PROVIDER_ENV.test(key))) as Record<string, string>
  };
}
