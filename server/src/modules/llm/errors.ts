import { AppError } from "../../lib/errors.ts";

export type LlmErrorKind =
  | "auth"
  | "rate_limit"
  | "provider_quota"
  | "context_length"
  | "content_filter"
  | "timeout"
  | "unavailable"
  | "no_model"
  | "bad_request"
  | "budget";

const RETRYABLE = new Set<LlmErrorKind>(["rate_limit", "timeout", "unavailable"]);

const MESSAGES: Record<LlmErrorKind, string> = {
  auth: "El proveedor de modelos rechazó la credencial.",
  rate_limit: "El proveedor de modelos limitó las solicitudes; reintentamos más tarde.",
  provider_quota: "La cuenta del proveedor agotó su saldo o cuota. Revisá la facturación o elegí otra conexión.",
  context_length: "El pedido supera la ventana de contexto del modelo.",
  content_filter: "El proveedor bloqueó la respuesta por sus filtros de contenido.",
  timeout: "El proveedor de modelos tardó demasiado en responder.",
  unavailable: "El proveedor de modelos no está disponible.",
  no_model: "El agente no encontró un modelo compatible disponible. Revisá las conexiones de inferencia.",
  bad_request: "El proveedor de modelos rechazó la solicitud.",
  budget: "Se alcanzó el presupuesto de modelos y no hay un modelo local disponible."
};

/**
 * Error normalizado de cualquier proveedor. Los reintentables salen con 503 (la cola
 * reintenta con backoff, respetando retryAfterMs); el resto con 422 (falla definitiva).
 */
export class LlmError extends AppError {
  readonly retryable: boolean;

  constructor(
    readonly kind: LlmErrorKind,
    readonly detail: string = "",
    readonly options: { providerStatus?: number; retryAfterMs?: number; provider?: string } = {}
  ) {
    super(RETRYABLE.has(kind) ? 503 : 422, `llm_${kind}`, detail ? `${MESSAGES[kind]} ${detail}`.trim() : MESSAGES[kind], {
      kind,
      ...(options.provider ? { provider: options.provider } : {}),
      ...(options.providerStatus ? { providerStatus: options.providerStatus } : {}),
      ...(options.retryAfterMs !== undefined ? { retryAfterMs: options.retryAfterMs } : {})
    });
    this.retryable = RETRYABLE.has(kind);
  }

  get retryAfterMs(): number | undefined {
    return this.options.retryAfterMs;
  }
}

/** Retry-After en segundos o fecha HTTP, retry-after-ms, o RetryInfo de Google ("30s"). */
export function parseRetryAfter(headers: Headers | null, body?: unknown): number | undefined {
  const ms = headers?.get("retry-after-ms");
  if (ms && Number.isFinite(Number(ms))) return Math.max(0, Number(ms));
  const value = headers?.get("retry-after");
  if (value) {
    if (/^\d+(\.\d+)?$/.test(value.trim())) return Math.round(Number(value) * 1000);
    const date = Date.parse(value);
    if (Number.isFinite(date)) return Math.max(0, date - Date.now());
  }
  const details = (body as { error?: { details?: Array<{ retryDelay?: string }> } })?.error?.details;
  const delay = Array.isArray(details) ? details.find((item) => typeof item?.retryDelay === "string")?.retryDelay : undefined;
  if (delay) {
    const seconds = Number.parseFloat(delay);
    if (Number.isFinite(seconds)) return Math.round(seconds * 1000);
  }
  return undefined;
}

function providerMessage(body: unknown): { message: string; code: string } {
  if (typeof body === "string") return { message: body, code: "" };
  const b = body as Record<string, any> | null;
  const error = b?.error ?? b;
  const message = typeof error === "string" ? error : String(error?.message ?? b?.message ?? b?.detail ?? "");
  const code = String(error?.code ?? error?.type ?? error?.status ?? b?.code ?? b?.type ?? "");
  return { message, code };
}

const CONTEXT = /context.?(length|window)|too long|maximum context|max(imum)?.{0,20}tokens|token limit|prompt is too long|input is too long|reduce the length/i;
const FILTER = /content.?(filter|policy|management)|safety|moderation|blocked|harm/i;

/** Clasifica una respuesta HTTP fallida sin copiar datos sensibles (se recorta y se limpia la credencial). */
export function classifyHttpError(status: number, body: unknown, headers: Headers | null, scrub: (text: string) => string, provider?: string): LlmError {
  const { message, code } = providerMessage(body);
  const text = `${code} ${message}`;
  const detail = scrub(message).replace(/\s+/g, " ").slice(0, 200);
  const base = { providerStatus: status, provider };
  // Gemini responde 429 RESOURCE_EXHAUSTED ("exceeded your current quota") también para el
  // límite por minuto. Si indica cuándo reintentar y no es la cuota diaria, es rate limit.
  if (status === 429) {
    const retryAfterMs = parseRetryAfter(headers, body);
    const daily = /per.?day|daily/i.test(typeof body === "string" ? body : JSON.stringify(body ?? ""));
    if (retryAfterMs !== undefined && retryAfterMs <= 120_000 && !daily) return new LlmError("rate_limit", detail, { ...base, retryAfterMs });
  }
  if (status === 402 || ([403, 429].includes(status) && /insufficient[_ ](?:quota|balance|credits)|credit balance is too low|no credits remaining|exceeded your current quota|check your plan and billing|resource has been exhausted|余额不足|可用资源包/i.test(text))) {
    return new LlmError("provider_quota", detail, base);
  }
  if (status === 401 || status === 403) return new LlmError(FILTER.test(text) ? "content_filter" : "auth", detail, base);
  if (status === 429) return new LlmError("rate_limit", detail, { ...base, retryAfterMs: parseRetryAfter(headers, body) });
  if (status === 408 || status === 504) return new LlmError("timeout", detail, base);
  if (status === 413) return new LlmError("context_length", detail, base);
  if (status >= 500) return new LlmError("unavailable", detail, { ...base, retryAfterMs: parseRetryAfter(headers, body) });
  if (CONTEXT.test(text)) return new LlmError("context_length", detail, base);
  if (FILTER.test(text)) return new LlmError("content_filter", detail, base);
  return new LlmError("bad_request", detail, base);
}

export function classifyNetworkError(error: unknown, provider?: string): LlmError {
  if (error instanceof LlmError) return error;
  const name = (error as { name?: string })?.name ?? "";
  if (name === "TimeoutError" || name === "AbortError") return new LlmError("timeout", "", { provider });
  const cause = (error as { cause?: { code?: string } })?.cause?.code ?? "";
  return new LlmError("unavailable", cause ? `(${cause})` : "", { provider });
}
