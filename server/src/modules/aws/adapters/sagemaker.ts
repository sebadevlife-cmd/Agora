import { AppError } from "../../../lib/errors.ts";
import { withAwsCall } from "../audit.ts";
import { awsCall, awsFailure } from "../transport.ts";
import type { AwsAllowlist, AwsConnectionRow, AwsScope, AwsSession } from "../types.ts";

// SageMaker Runtime: lo invoca la función Lambda con su propio rol. Ágora no
// tiene permisos sobre el endpoint y el agente no puede invocarlo.

export async function invokeScore(
  scope: AwsScope,
  connection: AwsConnectionRow,
  allowlist: AwsAllowlist,
  session: AwsSession,
  endpoint: string,
  text: string
): Promise<{ score: number; label: string }> {
  if (!allowlist.sagemakerEndpoints.includes(endpoint)) {
    throw new AppError(403, "aws_endpoint_not_allowed", "El endpoint pedido no está autorizado en la conexión.");
  }
  return withAwsCall(scope, { service: "sagemaker", operation: "sagemaker.InvokeEndpoint", resource: endpoint }, async () => {
    const response = await awsCall({
      service: "sagemaker",
      region: connection.region,
      method: "POST",
      host: `runtime.sagemaker.${connection.region}.amazonaws.com`,
      path: `/endpoints/${endpoint}/invocations`,
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ inputs: text }),
      credentials: session.credentials,
      operation: "sagemaker.InvokeEndpoint",
      timeoutMs: 20_000
    });
    if (response.status !== 200) throw awsFailure(response.status, "sagemaker.InvokeEndpoint", response.body);
    let parsed: { score?: unknown; label?: unknown };
    try {
      parsed = JSON.parse(response.body) as { score?: unknown; label?: unknown };
    } catch {
      throw new AppError(502, "aws_sagemaker_invalid_body", "El endpoint devolvió una respuesta ilegible.");
    }
    const score = Number(parsed.score);
    if (!Number.isFinite(score)) throw new AppError(502, "aws_sagemaker_invalid_body", "El endpoint no devolvió un puntaje.");
    return { score, label: String(parsed.label ?? (score >= 0.5 ? "adecuada" : "a mejorar")) };
  });
}
