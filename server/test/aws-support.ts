import type { ApiClient, TestContext } from "./helpers.ts";
import { ALL_AWS_SERVICES } from "../src/modules/aws/double.ts";

// El doble vive en src para que el servidor de desarrollo pueda usarlo con
// AWS_TRANSPORT=double. Acá quedan sólo los atajos de la API de prueba.

export {
  ALL_AWS_SERVICES, AWS_ALLOWLIST, AWS_BOOTSTRAP, AWS_PRINCIPAL_ARN, AWS_REGION, AWS_ROLE_ARN,
  AWS_SERVICES, createAwsDouble
} from "../src/modules/aws/double.ts";
export type { AwsDouble, AwsDoubleOptions } from "../src/modules/aws/double.ts";

export async function createAwsConnectionAs(client: ApiClient, overrides: Record<string, unknown> = {}) {
  const { AWS_ALLOWLIST, AWS_BOOTSTRAP, AWS_REGION, AWS_ROLE_ARN, AWS_SERVICES } = await import("../src/modules/aws/double.ts");
  return client.post("/aws/connections", {
    name: overrides.name ?? `Cuenta clínica ${Math.random().toString(36).slice(2, 8)}`,
    region: AWS_REGION,
    roleArn: AWS_ROLE_ARN,
    bootstrap: AWS_BOOTSTRAP,
    services: AWS_SERVICES,
    allowlist: AWS_ALLOWLIST,
    ...overrides
  });
}

export async function putAs(t: TestContext, cookie: string, url: string, payload: unknown) {
  return t.app.inject({ method: "PUT", url: `/api/v1${url}`, payload: payload as object, headers: { cookie } });
}

export async function grantAws(t: TestContext, cookie: string, roomId: string, connectionId: string, overrides: Record<string, unknown> = {}) {
  return putAs(t, cookie, `/rooms/${roomId}/aws/grants`, {
    connectionId,
    services: ALL_AWS_SERVICES,
    ...overrides
  });
}
