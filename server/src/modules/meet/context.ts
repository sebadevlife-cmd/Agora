import { z } from "zod";
import type { Config } from "../../lib/config.ts";
import type { ModuleContext } from "../../lib/module.ts";
import { createMeetProvider, type MeetProvider } from "./providers.ts";

const envSchema = z.object({
  LIVEKIT_API_KEY: z.string().optional(),
  LIVEKIT_API_SECRET: z.string().optional(),
  LIVEKIT_AGENT_NAME: z.string().default("agora-voice"),
  AGORA_PUBLIC_URL: z.string().url().optional(),
  MEET_TURN_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120_000).default(25_000),
  MEET_SERVICE_TOKEN_TTL_MINUTES: z.coerce.number().int().min(5).max(24 * 60).default(360),
  MEET_GUEST_SECRET: z.string().min(16).optional(),
  MEET_GUEST_MAX_HOURS: z.coerce.number().int().min(1).max(24 * 30).default(24 * 7),
  S3_ENDPOINT: z.string().optional(),
  S3_REGION: z.string().default("us-east-1"),
  S3_BUCKET: z.string().optional(),
  S3_ACCESS_KEY: z.string().optional(),
  S3_SECRET_KEY: z.string().optional(),
  S3_FORCE_PATH_STYLE: z.string().optional(),
  MEET_EGRESS_PREFIX: z.string().default("reuniones")
});

export interface MeetEnv {
  agentName: string;
  publicUrl: string;
  turnTimeoutMs: number;
  serviceTokenTtlMinutes: number;
  guestSecret: string;
  guestMaxHours: number;
  webhook: { apiKey: string; apiSecret: string } | null;
  egress: { prefix: string; s3: Record<string, unknown> } | null;
}

export function loadMeetEnv(config: Pick<Config, "env" | "host" | "port">, env: NodeJS.ProcessEnv = process.env): MeetEnv {
  const parsed = envSchema.parse(Object.fromEntries(Object.entries(env).filter(([, value]) => value !== "")));
  const guestSecret = parsed.MEET_GUEST_SECRET ?? parsed.LIVEKIT_API_SECRET ?? (config.env === "production" ? "" : "agora-dev-guest-secret-change-me");
  return {
    agentName: parsed.LIVEKIT_AGENT_NAME,
    publicUrl: (parsed.AGORA_PUBLIC_URL ?? `http://${config.host === "0.0.0.0" ? "127.0.0.1" : config.host}:${config.port}`).replace(/\/$/, ""),
    turnTimeoutMs: parsed.MEET_TURN_TIMEOUT_MS,
    serviceTokenTtlMinutes: parsed.MEET_SERVICE_TOKEN_TTL_MINUTES,
    guestSecret,
    guestMaxHours: parsed.MEET_GUEST_MAX_HOURS,
    webhook: parsed.LIVEKIT_API_KEY && parsed.LIVEKIT_API_SECRET ? { apiKey: parsed.LIVEKIT_API_KEY, apiSecret: parsed.LIVEKIT_API_SECRET } : null,
    egress: parsed.S3_BUCKET && parsed.S3_ACCESS_KEY && parsed.S3_SECRET_KEY
      ? {
          prefix: parsed.MEET_EGRESS_PREFIX,
          s3: {
            access_key: parsed.S3_ACCESS_KEY,
            secret: parsed.S3_SECRET_KEY,
            region: parsed.S3_REGION,
            bucket: parsed.S3_BUCKET,
            ...(parsed.S3_ENDPOINT ? { endpoint: parsed.S3_ENDPOINT } : {}),
            force_path_style: parsed.S3_FORCE_PATH_STYLE === "true" || parsed.S3_FORCE_PATH_STYLE === "1"
          }
        }
      : null
  };
}

export interface Meet {
  provider: MeetProvider;
  env: MeetEnv;
}

const meets = new WeakMap<ModuleContext, Meet>();

/** Proveedor y ajustes de Meet de la instancia de la app (uno por buildApp). */
export function meetOf(ctx: ModuleContext): Meet {
  let meet = meets.get(ctx);
  if (!meet) {
    meet = { provider: createMeetProvider(process.env), env: loadMeetEnv(ctx.config) };
    meets.set(ctx, meet);
  }
  return meet;
}
