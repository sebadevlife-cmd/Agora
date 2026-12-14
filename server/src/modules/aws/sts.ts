import { AppError } from "../../lib/errors.ts";
import { awsCall, awsFailure } from "./transport.ts";
import type { AwsCredentials, AwsSession } from "./types.ts";

// Credenciales temporales por STS AssumeRole con el ExternalId de la conexión.
// El bootstrap (el principal de la propia organización de Ágora) se lee de la
// bóveda y se queda en memoria: nunca se guarda en la base ni se loguea.

const sessions = new Map<string, AwsSession>();
const RENEW_BEFORE_MS = 60_000;
const DEFAULT_TTL_SECONDS = 900;

export function clearAwsSessions(): void {
  sessions.clear();
}

/** Los tests siembran sesiones vencidas o válidas sin pasar por la red. */
export function rememberAwsSession(key: string, session: AwsSession): void {
  sessions.set(key, session);
}

export function sessionKey(roleArn: string, externalId: string): string {
  return `${roleArn}|${externalId}`;
}

export function parseBootstrap(raw: string): AwsCredentials {
  const text = raw.trim();
  if (text.startsWith("{")) {
    try {
      const parsed = JSON.parse(text) as Partial<AwsCredentials> & { apiKey?: string };
      if (parsed.accessKeyId && parsed.secretAccessKey) {
        return { accessKeyId: parsed.accessKeyId, secretAccessKey: parsed.secretAccessKey, ...(parsed.sessionToken ? { sessionToken: parsed.sessionToken } : {}) };
      }
    } catch {
      // cae al error de abajo
    }
    throw new AppError(400, "aws_bootstrap_invalid", "El bootstrap de AWS no tiene accessKeyId/secretAccessKey.");
  }
  const match = /^((?:AKIA|ASIA)[A-Z0-9]{12,}):([^:]+)(?::(.+))?$/.exec(text);
  if (match) return { accessKeyId: match[1]!, secretAccessKey: match[2]!, ...(match[3] ? { sessionToken: match[3] } : {}) };
  throw new AppError(400, "aws_bootstrap_invalid", "El bootstrap de AWS no tiene accessKeyId/secretAccessKey.");
}

const tagOf = (xml: string, name: string): string | undefined =>
  new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(xml)?.[1]?.trim();

/** Lee un campo del XML de STS (respuestas planas, sin librería). */
export const xmlTag = tagOf;

export interface AssumeRoleInput {
  region: string;
  roleArn: string;
  externalId: string;
  bootstrap: string;
  /** Fuerza una sesión nueva (renovación explícita). */
  force?: boolean;
  sessionName?: string;
}

export async function assumeRole(input: AssumeRoleInput): Promise<AwsSession> {
  const key = sessionKey(input.roleArn, input.externalId);
  const cached = sessions.get(key);
  if (cached && !input.force && cached.expiresAt - RENEW_BEFORE_MS > Date.now()) return cached;

  const bootstrap = parseBootstrap(input.bootstrap);
  const body = new URLSearchParams({
    Action: "AssumeRole",
    Version: "2011-06-15",
    RoleArn: input.roleArn,
    RoleSessionName: (input.sessionName ?? "agora-connector").replace(/[^A-Za-z0-9+=,.@_-]/g, "-").slice(0, 64),
    ExternalId: input.externalId,
    DurationSeconds: String(DEFAULT_TTL_SECONDS)
  }).toString();

  const response = await awsCall({
    service: "sts",
    region: input.region,
    method: "POST",
    host: `sts.${input.region}.amazonaws.com`,
    path: "/",
    headers: { "content-type": "application/x-www-form-urlencoded; charset=utf-8" },
    body,
    credentials: bootstrap,
    operation: "sts.AssumeRole",
    timeoutMs: 15_000
  });
  if (response.status !== 200) {
    if (response.status === 403) {
      throw new AppError(403, "aws_assume_role_denied", "AWS rechazó asumir el rol. Revisá la política de confianza, el ExternalId y el reloj del servidor.");
    }
    throw awsFailure(response.status, "sts.AssumeRole", response.body);
  }

  const accessKeyId = tagOf(response.body, "AccessKeyId");
  const secretAccessKey = tagOf(response.body, "SecretAccessKey");
  const sessionToken = tagOf(response.body, "SessionToken");
  const expiration = tagOf(response.body, "Expiration");
  if (!accessKeyId || !secretAccessKey || !sessionToken) {
    throw new AppError(502, "aws_sts_invalid_response", "STS respondió sin credenciales utilizables.");
  }
  const expiresAt = expiration ? Date.parse(expiration) : Number.NaN;
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
    throw new AppError(401, "aws_credentials_expired", "STS devolvió credenciales ya vencidas. Revisá el reloj del servidor.");
  }

  const session: AwsSession = {
    credentials: { accessKeyId, secretAccessKey, sessionToken },
    expiresAt,
    assumedRoleArn: tagOf(response.body, "Arn") ?? input.roleArn
  };
  sessions.set(key, session);
  return session;
}
