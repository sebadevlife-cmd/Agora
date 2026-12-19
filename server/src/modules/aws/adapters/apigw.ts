import { AppError } from "../../../lib/errors.ts";
import { withAwsCall } from "../audit.ts";
import { DEFAULT_API_ROUTE_KEY } from "../demo.ts";
import type { LambdaEvent } from "../schema.ts";
import { awsCall, awsFailure } from "../transport.ts";
import type { AwsAllowlist, AwsApiRoute, AwsConnectionRow, AwsScope, AwsSession } from "../types.ts";
import type { NormalizedReturn } from "./lambda.ts";

// API Gateway: ruta fija con autenticación IAM, firmada con SigV4 (servicio
// «execute-api»). La ruta la elige el servidor por clave; el agente no manda URL.

export function normalizeRoute(allowlist: AwsAllowlist): AwsApiRoute {
  const route = allowlist.apiRoutes.find((item) => item.key === DEFAULT_API_ROUTE_KEY) ?? allowlist.apiRoutes[0];
  if (!route) throw new AppError(403, "aws_api_route_not_allowed", "La conexión no tiene una ruta de API Gateway autorizada.");
  return route;
}

export async function invokeNormalize(
  scope: AwsScope,
  connection: AwsConnectionRow,
  allowlist: AwsAllowlist,
  session: AwsSession,
  event: LambdaEvent
): Promise<NormalizedReturn> {
  const route = normalizeRoute(allowlist);
  const resource = `${route.apiId}/${route.stage}/${route.method}${route.path}`;
  return withAwsCall(scope, { service: "apigw", operation: "execute-api.Invoke", resource }, async () => {
    const response = await awsCall({
      service: "execute-api",
      region: connection.region,
      method: route.method,
      host: `${route.apiId}.execute-api.${connection.region}.amazonaws.com`,
      path: `/${route.stage}${route.path}`,
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(event),
      credentials: session.credentials,
      operation: "execute-api.Invoke",
      timeoutMs: 30_000,
      local: { scope, connection, allowlist, session }
    });
    if (response.status !== 200) throw awsFailure(response.status, "execute-api.Invoke", response.body);
    try {
      return JSON.parse(response.body) as NormalizedReturn;
    } catch {
      throw new AppError(502, "aws_apigw_invalid_body", "La ruta devolvió una respuesta ilegible.");
    }
  });
}
