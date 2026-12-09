import { z } from "zod";

const flag = z.enum(["true", "false", "1", "0"]).transform((value) => value === "true" || value === "1");

const schema = z.object({
  GOOGLE_MODE: z.enum(["auto", "mock", "live"]).default("auto"),
  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),
  GOOGLE_REDIRECT_URI: z.string().url().optional(),
  /** URL pública de Ágora (enlaces a la sala en eventos de calendario, redirect por defecto, webhooks). */
  PUBLIC_BASE_URL: z.string().url().optional(),
  /** URL pública HTTPS para notificaciones push de Drive (changes.watch). Sin ella, sólo sondeo. */
  GOOGLE_WEBHOOK_URL: z.string().url().optional(),
  GOOGLE_SYNC_INTERVAL_MS: z.coerce.number().int().min(10_000).default(5 * 60_000),
  GOOGLE_MAX_ITEMS_PER_LINK: z.coerce.number().int().min(1).max(5000).default(500),
  GOOGLE_MAX_DEPTH: z.coerce.number().int().min(0).max(20).default(5),
  GOOGLE_MAX_FILE_MB: z.coerce.number().positive().default(20),
  /** PDFs y archivos de Office: copia temporal convertida a Google Docs para extraer texto (requiere drive.file). */
  GOOGLE_CONVERT_OFFICE: flag.default(true),
  GOOGLE_TIMEOUT_MS: z.coerce.number().int().positive().default(20_000),
  GOOGLE_API_BASE: z.string().url().default("https://www.googleapis.com"),
  GOOGLE_OAUTH_BASE: z.string().url().default("https://accounts.google.com"),
  GOOGLE_TOKEN_URL: z.string().url().default("https://oauth2.googleapis.com/token")
});

export interface GoogleSettings {
  mode: "mock" | "live";
  oauth: { clientId: string; clientSecret: string } | null;
  redirectUri: string;
  publicBaseUrl: string;
  webhookUrl: string | null;
  syncIntervalMs: number;
  maxItemsPerLink: number;
  maxDepth: number;
  maxFileBytes: number;
  convertOffice: boolean;
  timeoutMs: number;
  apiBase: string;
  oauthBase: string;
  tokenUrl: string;
}

/**
 * Sin credenciales (GOOGLE_CLIENT_ID/SECRET) el modo "auto" usa un Google falso en memoria con
 * datos de ejemplo: todas las rutas y tools funcionan sin red (demos y tests).
 * La cuenta de servicio se carga por organización desde la API (bóveda), no por entorno.
 */
export function loadGoogleSettings(env: NodeJS.ProcessEnv = process.env, appEnv = "development"): GoogleSettings {
  const parsed = schema.parse(Object.fromEntries(Object.entries(env).filter(([, value]) => value !== "")));
  const oauth = parsed.GOOGLE_CLIENT_ID && parsed.GOOGLE_CLIENT_SECRET
    ? { clientId: parsed.GOOGLE_CLIENT_ID, clientSecret: parsed.GOOGLE_CLIENT_SECRET }
    : null;
  const mode = parsed.GOOGLE_MODE === "auto" ? (oauth && appEnv !== "test" ? "live" : "mock") : parsed.GOOGLE_MODE;
  const publicBaseUrl = (parsed.PUBLIC_BASE_URL ?? "http://127.0.0.1:4300").replace(/\/+$/, "");
  return {
    mode,
    oauth,
    redirectUri: parsed.GOOGLE_REDIRECT_URI ?? `${publicBaseUrl}/api/v1/integrations/google/oauth/callback`,
    publicBaseUrl,
    webhookUrl: parsed.GOOGLE_WEBHOOK_URL ?? null,
    syncIntervalMs: parsed.GOOGLE_SYNC_INTERVAL_MS,
    maxItemsPerLink: parsed.GOOGLE_MAX_ITEMS_PER_LINK,
    maxDepth: parsed.GOOGLE_MAX_DEPTH,
    maxFileBytes: Math.round(parsed.GOOGLE_MAX_FILE_MB * 1024 * 1024),
    convertOffice: parsed.GOOGLE_CONVERT_OFFICE,
    timeoutMs: parsed.GOOGLE_TIMEOUT_MS,
    apiBase: parsed.GOOGLE_API_BASE.replace(/\/+$/, ""),
    oauthBase: parsed.GOOGLE_OAUTH_BASE.replace(/\/+$/, ""),
    tokenUrl: parsed.GOOGLE_TOKEN_URL
  };
}
