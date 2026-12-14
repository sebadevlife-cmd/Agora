import { AppError } from "../../lib/errors.ts";
import { signV4 } from "../llm/adapters/aws.ts";
import type { AwsCredentials, AwsLocalContext } from "./types.ts";

// Una sola puerta de red para el conector. El transporte real firma SigV4 y usa
// fetch; los tests instalan un doble con setAwsTransport() y nunca tocan AWS.

export type AwsServiceName = "sts" | "s3" | "es" | "bedrock" | "execute-api" | "sagemaker" | "dynamodb";

export interface AwsCall {
  service: AwsServiceName;
  region: string;
  method: "GET" | "POST" | "PUT" | "HEAD";
  /** Host sin esquema: bucket.s3.us-east-1.amazonaws.com. */
  host: string;
  path: string;
  query?: Record<string, string>;
  headers?: Record<string, string>;
  body?: string;
  credentials: AwsCredentials;
  /** Operación lógica para el doble y para la traza: s3.GetObject, es.Search... */
  operation: string;
  timeoutMs?: number;
  /** Sólo para dobles locales (API Gateway → Lambda). El transporte real lo ignora. */
  local?: AwsLocalContext;
}

export interface AwsResponse {
  status: number;
  body: string;
}

export interface AwsTransport {
  call(call: AwsCall): Promise<AwsResponse>;
}

const urlOf = (call: AwsCall): string => {
  const url = new URL(`https://${call.host}${call.path}`);
  for (const [key, value] of Object.entries(call.query ?? {})) url.searchParams.set(key, value);
  return url.toString();
};

export const realAwsTransport: AwsTransport = {
  async call(call) {
    const url = urlOf(call);
    const { host: _host, ...headers } = signV4({
      method: call.method,
      url,
      headers: call.headers ?? {},
      body: call.body,
      region: call.region,
      service: call.service,
      credentials: call.credentials
    });
    const controller = new AbortController();
    const timeoutMs = call.timeoutMs ?? 30_000;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(url, { method: call.method, headers, body: call.body, signal: controller.signal });
      return { status: response.status, body: await response.text() };
    } catch (error) {
      const timedOut = (error as { name?: string })?.name === "AbortError";
      // 5xx: la cola de trabajos reintenta. No inventamos una respuesta.
      throw new AppError(timedOut ? 504 : 502, timedOut ? "aws_timeout" : "aws_unreachable",
        timedOut ? "AWS no respondió a tiempo. Se reintenta." : "No pudimos conectar con AWS. Se reintenta.");
    } finally {
      clearTimeout(timer);
    }
  }
};

let override: AwsTransport | null = null;

/**
 * Modo pedido por entorno, sólo fuera de producción:
 * - "double": el doble local (lo instala src/server.ts al arrancar).
 * - "none": corta el transporte para ver el error limpio, sin llamar a AWS.
 * Cualquier otro valor usa el transporte real.
 */
export function awsTransportMode(): "double" | "none" | "real" {
  if (process.env.NODE_ENV === "production") return "real";
  const mode = (process.env.AWS_TRANSPORT ?? "").trim().toLowerCase();
  return mode === "double" || mode === "none" ? mode : "real";
}

/** Instala un doble (tests) o vuelve al transporte real con null. */
export function setAwsTransport(transport: AwsTransport | null): void {
  override = transport;
}

export function hasAwsTransport(): boolean {
  return override !== null;
}

export function transportFor(): AwsTransport {
  if (override) return override;
  const mode = awsTransportMode();
  if (mode === "none") {
    throw new AppError(500, "aws_transport_not_configured", "El conector no tiene transporte configurado: no se llama a AWS.");
  }
  if (mode === "double") {
    throw new AppError(500, "aws_transport_not_configured", "Falta instalar el doble local del conector al arrancar.");
  }
  if (process.env.NODE_ENV === "test") {
    // El CI normal no gasta un peso ni depende de la red.
    throw new AppError(500, "aws_transport_not_configured", "Las pruebas no llaman a AWS: falta registrar un doble con setAwsTransport().");
  }
  return realAwsTransport;
}

export const awsCall = (call: AwsCall): Promise<AwsResponse> => transportFor().call(call);

/** Error uniforme para respuestas que no podemos interpretar. */
export function awsFailure(status: number, operation: string, body: string): AppError {
  if (status === 401) return new AppError(401, "aws_credentials_expired", "Las credenciales temporales vencieron. Se piden nuevas al reintentar.");
  if (status === 403) return new AppError(403, "aws_access_denied", `AWS rechazó ${operation}. Revisá los permisos del rol y la lista permitida.`);
  if (status === 404) return new AppError(404, "aws_resource_not_found", `No encontramos el recurso de ${operation}.`);
  if (status === 429) return new AppError(429, "aws_throttled", "AWS pidió bajar el ritmo. Se reintenta.");
  const detail = body.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 180);
  return new AppError(status >= 500 ? 502 : 400, "aws_call_failed",
    `Falló ${operation}${detail ? `: ${detail}` : "."}`);
}
