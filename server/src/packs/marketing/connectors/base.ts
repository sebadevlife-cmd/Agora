import { createHash } from "node:crypto";
import { AppError, badRequest } from "../../../lib/errors.ts";
import type { ToolContext } from "../../../modules/packs/index.ts";

/**
 * Conectores del pack. Cada uno lee una credencial de la bóveda (JSON en un solo secreto
 * por proveedor). Sin secreto —o con MARKETING_CONNECTORS_MODE=mock, o config.mode="mock"
 * en la sala— responde en modo simulado, determinista y sin red, para demos y tests.
 * Con config.mode="live" en la sala, la falta de credencial es un error explícito.
 */

export type ConnectorMode<T> = { mode: "mock" } | { mode: "live"; creds: T };

export const connectorsMode = (): "auto" | "mock" =>
  process.env.MARKETING_CONNECTORS_MODE === "mock" ? "mock" : "auto";

export async function resolveConnector<T>(
  ctx: ToolContext,
  secretName: string,
  parse: (raw: Record<string, unknown>) => T
): Promise<ConnectorMode<T>> {
  const wanted = ctx.config.mode;
  if (wanted === "mock" || (connectorsMode() === "mock" && wanted !== "live")) return { mode: "mock" };
  let raw: string;
  try {
    raw = await ctx.secret(secretName);
  } catch (error) {
    if (error instanceof AppError && error.code === "not_found") {
      if (wanted === "live") {
        throw badRequest("connector_not_configured", `Falta el secreto «${secretName}» para usar el conector en modo real.`);
      }
      return { mode: "mock" };
    }
    throw error;
  }
  let value: Record<string, unknown>;
  try {
    const parsed = JSON.parse(raw) as unknown;
    value = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : { value: raw };
  } catch {
    value = { value: raw };
  }
  try {
    return { mode: "live", creds: parse(value) };
  } catch {
    throw badRequest("connector_misconfigured", `El secreto «${secretName}» no tiene el formato esperado.`);
  }
}

export const str = (value: unknown, name: string): string => {
  if (typeof value !== "string" || !value.trim()) throw new Error(`Falta ${name}`);
  return value.trim();
};

export const httpsUrl = (value: unknown, name: string): string => {
  const url = new URL(str(value, name));
  if (url.protocol !== "https:") throw new Error(`${name} debe ser https`);
  return url.toString().replace(/\/$/, "");
};

const TIMEOUT_MS = 20_000;

/** fetch con tiempo límite. 4xx del proveedor: error de la tool (sin reintento); 5xx o red: reintento del trabajo. */
export async function httpJson<T = unknown>(
  provider: string,
  url: string,
  init: { method?: string; headers?: Record<string, string>; body?: unknown } = {}
): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, {
      method: init.method ?? (init.body === undefined ? "GET" : "POST"),
      headers: { accept: "application/json", ...(init.body === undefined ? {} : { "content-type": "application/json" }), ...(init.headers ?? {}) },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
  } catch {
    throw new AppError(502, "connector_unreachable", `No pudimos conectar con ${provider}.`);
  }
  const text = await response.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = { raw: text.slice(0, 500) };
  }
  if (response.status >= 500) throw new AppError(502, "connector_error", `${provider} respondió ${response.status}.`);
  if (response.status >= 400) {
    throw new AppError(422, "connector_rejected", `${provider} rechazó la operación (${response.status}).`, { status: response.status });
  }
  return body as T;
}

// --- Modo simulado -----------------------------------------------------------

export interface MockCall {
  orgId: string;
  roomId: string;
  tool: string;
  args: unknown;
  idempotencyKey: string;
  at: string;
}

/** Registro en memoria de lo que «habría salido» en modo simulado (útil para tests y demos). */
export const mockLog: MockCall[] = [];

export function recordMock(ctx: ToolContext, tool: string, args: unknown): void {
  mockLog.push({ orgId: ctx.actor.orgId, roomId: ctx.roomId, tool, args, idempotencyKey: ctx.idempotencyKey, at: new Date().toISOString() });
  if (mockLog.length > 5000) mockLog.splice(0, mockLog.length - 5000);
}

/** Id estable a partir de la clave de idempotencia: el mismo paso reintentado da el mismo id. */
export const mockId = (prefix: string, ...parts: unknown[]): string =>
  `${prefix}_${createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 16)}`;

/** Pseudoaleatorio determinista en [0, 1). */
export function seeded(seed: string): () => number {
  let state = createHash("sha256").update(seed).digest().readUInt32LE(0) || 1;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return ((state >>> 0) % 1_000_000) / 1_000_000;
  };
}

/** Período por defecto de los reportes: ayer (UTC). */
export function period(input: { dateFrom?: string; dateTo?: string }) {
  const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  const to = input.dateTo ?? (input.dateFrom && input.dateFrom > yesterday ? input.dateFrom : yesterday);
  return { from: input.dateFrom ?? to, to };
}

export const mockNote = "Modo simulado: no se contactó al proveedor (configurá el secreto para usar el modo real).";
