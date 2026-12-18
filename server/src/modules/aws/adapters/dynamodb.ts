import { AppError } from "../../../lib/errors.ts";
import { withAwsCall } from "../audit.ts";
import { awsCall, awsFailure } from "../transport.ts";
import type { AwsAllowlist, AwsConnectionRow, AwsScope, AwsSession } from "../types.ts";

// DynamoDB: escritura condicional idempotente por organización y ejecución.
// La hace la función Lambda; Ágora sólo lee el registro para mostrar la traza.

type AttributeValue = { S?: string; N?: string; BOOL?: boolean };
type AttributeMap = Record<string, AttributeValue>;

export const recordPk = (orgId: string, runId: string): string => `${orgId}#${runId}`;

function tableOf(allowlist: AwsAllowlist): string {
  const table = allowlist.dynamodbTables[0];
  if (!table) throw new AppError(403, "aws_table_not_allowed", "La conexión no tiene una tabla de DynamoDB autorizada.");
  return table;
}

const decode = (attributes: AttributeMap): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(attributes)) {
    out[key] = value.S ?? (value.N !== undefined ? Number(value.N) : value.BOOL);
  }
  return out;
};

export interface RecordInput {
  runId: string;
  correlationId: string;
  scenarioId: string;
  status: "scored" | "unscored";
  score: number | null;
  references: number;
}

export async function putRecord(
  scope: AwsScope,
  connection: AwsConnectionRow,
  allowlist: AwsAllowlist,
  session: AwsSession,
  input: RecordInput
): Promise<{ pk: string; created: boolean; item: Record<string, unknown> | null }> {
  const table = tableOf(allowlist);
  const pk = recordPk(scope.orgId, input.runId);
  const attributes: AttributeMap = {
    pk: { S: pk },
    sk: { S: "return" },
    runId: { S: input.runId },
    correlationId: { S: input.correlationId },
    scenarioId: { S: input.scenarioId },
    status: { S: input.status },
    references: { N: String(input.references) }
  };
  if (input.score !== null) attributes.score = { N: String(input.score) };

  return withAwsCall(scope, { service: "dynamodb", operation: "dynamodb.PutItem", resource: table }, async () => {
    const response = await awsCall({
      service: "dynamodb",
      region: connection.region,
      method: "POST",
      host: `dynamodb.${connection.region}.amazonaws.com`,
      path: "/",
      headers: { "content-type": "application/x-amz-json-1.0", "x-amz-target": "DynamoDB_20120810.PutItem" },
      body: JSON.stringify({ TableName: table, Item: attributes, ConditionExpression: "attribute_not_exists(pk)" }),
      credentials: session.credentials,
      operation: "dynamodb.PutItem",
      timeoutMs: 15_000
    });
    if (response.status === 200) {
      return { pk, created: true, item: decode(attributes) };
    }
    if (response.status === 400 && response.body.includes("ConditionalCheckFailedException")) {
      // Reintento del mismo paso: ya estaba escrito, no duplicamos.
      const existing = await readRecord(scope, connection, allowlist, session, input.runId);
      return { pk, created: false, item: existing };
    }
    throw awsFailure(response.status, "dynamodb.PutItem", response.body);
  });
}

export async function readRecord(
  scope: AwsScope,
  connection: AwsConnectionRow,
  allowlist: AwsAllowlist,
  session: AwsSession,
  runId: string
): Promise<Record<string, unknown> | null> {
  const table = tableOf(allowlist);
  const pk = recordPk(scope.orgId, runId);
  return withAwsCall(scope, { service: "dynamodb", operation: "dynamodb.GetItem", resource: table }, async () => {
    const response = await awsCall({
      service: "dynamodb",
      region: connection.region,
      method: "POST",
      host: `dynamodb.${connection.region}.amazonaws.com`,
      path: "/",
      headers: { "content-type": "application/x-amz-json-1.0", "x-amz-target": "DynamoDB_20120810.GetItem" },
      body: JSON.stringify({ TableName: table, Key: { pk: { S: pk }, sk: { S: "return" } }, ConsistentRead: true }),
      credentials: session.credentials,
      operation: "dynamodb.GetItem",
      timeoutMs: 15_000
    });
    if (response.status !== 200) throw awsFailure(response.status, "dynamodb.GetItem", response.body);
    const parsed = JSON.parse(response.body) as { Item?: AttributeMap };
    return parsed.Item ? decode(parsed.Item) : null;
  });
}

/** Prueba funcional explícita: DescribeTable, sin leer ni escribir filas. */
export async function describeTable(
  scope: AwsScope,
  connection: AwsConnectionRow,
  allowlist: AwsAllowlist,
  session: AwsSession
): Promise<{ ok: boolean; resource: string; detail: string }> {
  const table = tableOf(allowlist);
  return withAwsCall(scope, { service: "dynamodb", operation: "dynamodb.DescribeTable", resource: table }, async () => {
    const response = await awsCall({
      service: "dynamodb",
      region: connection.region,
      method: "POST",
      host: `dynamodb.${connection.region}.amazonaws.com`,
      path: "/",
      headers: { "content-type": "application/x-amz-json-1.0", "x-amz-target": "DynamoDB_20120810.DescribeTable" },
      body: JSON.stringify({ TableName: table }),
      credentials: session.credentials,
      operation: "dynamodb.DescribeTable",
      timeoutMs: 10_000
    });
    if (response.status !== 200) throw awsFailure(response.status, "dynamodb.DescribeTable", response.body);
    return { ok: true, resource: table, detail: "La tabla autorizada existe y el rol la puede describir." };
  });
}
