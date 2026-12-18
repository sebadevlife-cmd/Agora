import { AppError } from "../../../lib/errors.ts";
import type { AwsAllowlist, AwsConnectionRow, AwsScope, AwsSession } from "../types.ts";
import { awsCall, awsFailure } from "../transport.ts";
import { withAwsCall } from "../audit.ts";
import { DEMO_SCENARIO } from "../demo.ts";

// S3: lee un objeto de un prefijo autorizado. Sin listar buckets, sin buckets
// públicos y sin acceso al bucket completo.

export interface ScenarioPayload {
  id: string;
  title: string;
  summary: string;
  transcript: Array<{ speaker: string; text: string }>;
  facts: string[];
}

/** Valida que el objeto esté bajo un bucket y prefijo permitidos. */
export function assertObjectAllowed(allowlist: AwsAllowlist, objectKey: string): { bucket: string; key: string } {
  for (const bucket of allowlist.buckets) {
    for (const prefix of bucket.prefixes) {
      if (objectKey.startsWith(prefix)) return { bucket: bucket.name, key: objectKey };
    }
  }
  throw new AppError(403, "aws_bucket_not_allowed", "El objeto pedido no está bajo un prefijo autorizado de la conexión.");
}

export async function readScenario(
  scope: AwsScope,
  connection: AwsConnectionRow,
  allowlist: AwsAllowlist,
  session: AwsSession,
  objectKey: string
): Promise<ScenarioPayload & { bucket: string; objectKey: string }> {
  const allowed = assertObjectAllowed(allowlist, objectKey);
  return withAwsCall(scope, { service: "s3", operation: "s3.GetObject", resource: `${allowed.bucket}/${allowed.key}` }, async () => {
    const response = await awsCall({
      service: "s3",
      region: connection.region,
      method: "GET",
      host: `${allowed.bucket}.s3.${connection.region}.amazonaws.com`,
      path: `/${allowed.key}`,
      credentials: session.credentials,
      operation: "s3.GetObject",
      timeoutMs: 20_000
    });
    if (response.status !== 200) throw awsFailure(response.status, "s3.GetObject", response.body);
    let parsed: unknown;
    try {
      parsed = JSON.parse(response.body);
    } catch {
      throw new AppError(502, "aws_s3_invalid_body", "El escenario autorizado no es JSON.");
    }
    const value = parsed as Partial<ScenarioPayload>;
    return {
      id: String(value.id ?? DEMO_SCENARIO.id),
      title: String(value.title ?? DEMO_SCENARIO.title),
      summary: String(value.summary ?? DEMO_SCENARIO.summary),
      transcript: Array.isArray(value.transcript) ? value.transcript : [...DEMO_SCENARIO.transcript],
      facts: Array.isArray(value.facts) ? value.facts : [...DEMO_SCENARIO.facts],
      bucket: allowed.bucket,
      objectKey: allowed.key
    };
  });
}

/** Prueba funcional explícita: un HEAD del objeto autorizado, sin escribir. */
export async function headScenario(
  scope: AwsScope,
  connection: AwsConnectionRow,
  allowlist: AwsAllowlist,
  session: AwsSession,
  objectKey: string
): Promise<{ ok: boolean; resource: string; detail: string }> {
  const allowed = assertObjectAllowed(allowlist, objectKey);
  return withAwsCall(scope, { service: "s3", operation: "s3.HeadObject", resource: `${allowed.bucket}/${allowed.key}` }, async () => {
    const response = await awsCall({
      service: "s3",
      region: connection.region,
      method: "HEAD",
      host: `${allowed.bucket}.s3.${connection.region}.amazonaws.com`,
      path: `/${allowed.key}`,
      credentials: session.credentials,
      operation: "s3.HeadObject",
      timeoutMs: 10_000
    });
    if (response.status !== 200) throw awsFailure(response.status, "s3.HeadObject", response.body);
    return { ok: true, resource: `${allowed.bucket}/${allowed.key}`, detail: "El rol puede leer el objeto autorizado." };
  });
}
