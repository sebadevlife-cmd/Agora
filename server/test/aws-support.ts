import type { ApiClient, TestContext } from "./helpers.ts";
import { normalizeReturn } from "../src/modules/aws/adapters/lambda.ts";
import { DEMO_RUBRIC, DEMO_SCENARIO } from "../src/modules/aws/demo.ts";
import type { AwsCall, AwsResponse, AwsTransport } from "../src/modules/aws/transport.ts";

// Doble de prueba del conector: nunca llama a AWS. Simula STS, S3, OpenSearch,
// Bedrock, API Gateway (que ejecuta la Lambda de verdad contra el doble de
// SageMaker y DynamoDB) y las respuestas de datos.

export interface AwsDoubleOptions {
  bedrock?: "ok" | "fail";
  sagemaker?: "ok" | "fail";
  opensearch?: "ok" | "empty";
  expiredCredentials?: boolean;
}

export interface AwsDouble extends AwsTransport {
  calls: AwsCall[];
  items: Map<string, Record<string, { S?: string; N?: string }>>;
  options: AwsDoubleOptions;
  assumeRoleCalls: number;
  reset(): void;
}

export const AWS_ROLE_ARN = "arn:aws:iam::123456789012:role/agora-test";
export const AWS_PRINCIPAL_ARN = "arn:aws:iam::123456789012:role/agora-principal";
export const AWS_REGION = "us-east-1";
export const AWS_BOOTSTRAP = JSON.stringify({ accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "clave-secreta-de-prueba-123456" });

export const AWS_ALLOWLIST = {
  buckets: [{ name: "agora-demo-bucket", prefixes: ["simulaciones/clinica-2026/"] }],
  opensearch: { domainName: "agora-demo-search", index: "rubricas" },
  bedrock: { modelId: "amazon.nova-lite-v1:0" },
  apiRoutes: [{
    key: "normalize_return",
    apiId: "a1b2c3d4e5",
    stage: "prod",
    method: "POST",
    path: "/normalize",
    lambdaFunction: "agora-normalize"
  }],
  sagemakerEndpoints: ["agora-return-scorer"],
  dynamodbTables: ["agora_returns"]
};

export const AWS_SERVICES = {
  s3: true, opensearch: true, bedrock: true, apigw: true, lambda: true, sagemaker: true, dynamodb: true
};

export const ALL_AWS_SERVICES = ["s3", "opensearch", "bedrock", "apigw", "lambda", "sagemaker", "dynamodb"];

const credentialsXml = (expired: boolean): string => `<?xml version="1.0" encoding="UTF-8"?>
<AssumeRoleResponse><AssumeRoleResult><Credentials>
<AccessKeyId>ASIAEXAMPLE00000000</AccessKeyId>
<SecretAccessKey>secreto-temporal-de-prueba</SecretAccessKey>
<SessionToken>token-temporal-de-prueba</SessionToken>
<Expiration>${new Date(Date.now() + (expired ? -60_000 : 3_600_000)).toISOString()}</Expiration>
</Credentials><AssumedRoleUser><Arn>arn:aws:sts::123456789012:assumed-role/agora-test/session</Arn></AssumedRoleUser></AssumeRoleResult></AssumeRoleResponse>`;

const identityXml = `<?xml version="1.0" encoding="UTF-8"?>
<GetCallerIdentityResponse><GetCallerIdentityResult>
<Account>123456789012</Account><Arn>${AWS_PRINCIPAL_ARN}</Arn>
</GetCallerIdentityResult></GetCallerIdentityResponse>`;

const DRAFT_TEXT = [
  "La anamnesis fue ordenada: preguntaste irradiación y sudoración en los primeros minutos.",
  "Faltó registrar antecedentes y alergias.",
  "Para la próxima, confirmá el plan con el paciente y dejalo escrito en la historia."
].join(" ");

export function createAwsDouble(options: AwsDoubleOptions = {}): AwsDouble {
  const calls: AwsCall[] = [];
  const items = new Map<string, Record<string, { S?: string; N?: string }>>();
  const double: AwsDouble = {
    calls,
    items,
    options,
    assumeRoleCalls: 0,
    reset() {
      calls.length = 0;
      items.clear();
      double.assumeRoleCalls = 0;
    },
    async call(call: AwsCall): Promise<AwsResponse> {
      calls.push(call);
      switch (call.service) {
        case "sts":
          if (call.operation === "sts.AssumeRole") {
            double.assumeRoleCalls += 1;
            return { status: 200, body: credentialsXml(double.options.expiredCredentials === true) };
          }
          return { status: 200, body: identityXml };
        case "s3":
          return { status: 200, body: JSON.stringify(DEMO_SCENARIO) };
        case "es":
          return {
            status: 200,
            body: JSON.stringify(double.options.opensearch === "empty"
              ? { hits: { hits: [] } }
              : {
                  hits: {
                    hits: DEMO_RUBRIC.map((doc, index) => ({
                      _id: doc.id,
                      _score: 2 - index * 0.1,
                      _source: { title: doc.title, text: doc.text }
                    }))
                  }
                })
          };
        case "bedrock":
          if (double.options.bedrock === "fail") {
            return { status: 500, body: JSON.stringify({ message: "Bedrock no disponible" }) };
          }
          return {
            status: 200,
            body: JSON.stringify({
              output: { message: { content: [{ text: DRAFT_TEXT }] } },
              stopReason: "end_turn",
              usage: { inputTokens: 320, outputTokens: 90 }
            })
          };
        case "execute-api": {
          const event = JSON.parse(call.body ?? "{}") as unknown;
          const local = call.local;
          if (!local) return { status: 500, body: JSON.stringify({ message: "Sin contexto local" }) };
          const normalized = await normalizeReturn(local.scope, local.connection, local.allowlist, local.session, event);
          return { status: 200, body: JSON.stringify(normalized) };
        }
        case "sagemaker":
          if (double.options.sagemaker === "fail") {
            return { status: 500, body: JSON.stringify({ message: "Endpoint en servicio no encontrado" }) };
          }
          return { status: 200, body: JSON.stringify({ score: 0.82, label: "adecuada" }) };
        case "dynamodb": {
          const body = JSON.parse(call.body ?? "{}") as {
            TableName?: string;
            Item?: Record<string, { S?: string; N?: string }>;
            Key?: { pk?: { S?: string } };
          };
          if (call.operation === "dynamodb.DescribeTable") {
            return { status: 200, body: JSON.stringify({ Table: { TableName: body.TableName } }) };
          }
          if (call.operation === "dynamodb.PutItem") {
            const key = String(body.Item?.pk?.S ?? "");
            if (items.has(key)) {
              return { status: 400, body: JSON.stringify({ __type: "com.amazonaws.dynamodb.v20120810#ConditionalCheckFailedException" }) };
            }
            if (body.Item) items.set(key, body.Item);
            return { status: 200, body: "{}" };
          }
          const item = items.get(String(body.Key?.pk?.S ?? ""));
          return { status: 200, body: JSON.stringify(item ? { Item: item } : {}) };
        }
      }
    }
  };
  return double;
}

// --- Atajos de la API -------------------------------------------------------------

export async function createAwsConnectionAs(client: ApiClient, overrides: Record<string, unknown> = {}) {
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
