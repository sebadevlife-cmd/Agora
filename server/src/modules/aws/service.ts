import { requireRoomAccess } from "../../lib/access.ts";
import { isUuid, json, type Queryable } from "../../lib/db.ts";
import { AppError, badRequest, conflict, forbidden, notFound } from "../../lib/errors.ts";
import { newId } from "../../lib/ids.ts";
import { emit } from "../../lib/outbox.ts";
import type { Actor } from "../../lib/principal.ts";
import { enqueueTx } from "../jobs/queue.ts";
import type { Runtime } from "../jobs/runtime.ts";
import { getTool, defaultRequiresApproval } from "../tools/registry.ts";
import { vaultOf } from "../vault/module.ts";
import { listAwsAudit, type AwsAuditEntry } from "./audit.ts";
import { AWS_TOOL_IDS, RUN_SERVICES, SERVICE_TOOL_IDS } from "./catalog.ts";
import { DEFAULT_API_ROUTE_KEY, demoObjectKey } from "./demo.ts";
import { policyView, type PolicyView } from "./policy.ts";
import {
  AWS_SERVICES, allowlistSchema, connectionInput, connectionUpdateInput, grantInput,
  serviceLabels, type AwsAllowlistInput, type AwsService
} from "./schema.ts";
import { assumeRole, parseBootstrap, xmlTag } from "./sts.ts";
import { awsCall, awsFailure } from "./transport.ts";
import type {
  AwsAllowlist, AwsConnectionRow, AwsRunRow, AwsRunStatus, AwsRunStep, AwsScope, AwsServiceCheck, AwsTestSummary
} from "./types.ts";
import { describeTable } from "./adapters/dynamodb.ts";
import { pingIndex } from "./adapters/opensearch.ts";
import { headScenario } from "./adapters/s3.ts";

export type AwsRuntime = Pick<Runtime, "db" | "env">;

// --- Administración ---------------------------------------------------------------

/** Misma regla que el resto del admin: persona de la organización con rol admin. */
async function requireAwsAdmin(q: Queryable, actor: Actor): Promise<void> {
  if (actor.principal.type !== "human") throw forbidden("Sólo una persona administradora puede gestionar el conector AWS.");
  const [row] = await q.query<{ org_role: string }>(
    "SELECT org_role FROM app_user WHERE id = $1 AND org_id = $2 AND disabled_at IS NULL",
    [actor.principal.id, actor.orgId]
  );
  if (row?.org_role !== "admin") throw forbidden("Sólo la administración de la organización puede gestionar el conector AWS.");
}

export interface AwsConnectionDto {
  id: string;
  name: string;
  region: string;
  roleArn: string;
  externalId: string;
  enabled: boolean;
  services: Record<AwsService, boolean>;
  allowlist: AwsAllowlist;
  bootstrapSecret: string;
  hasBootstrap: boolean;
  principalArn: string | null;
  accountId: string;
  lastTest: AwsTestSummary | null;
  createdAt: string;
  updatedAt: string;
}

export const normalizeAllowlist = (raw: Partial<AwsAllowlistInput> | null | undefined): AwsAllowlist => {
  const source = raw ?? {};
  return allowlistSchema.parse({
    buckets: source.buckets ?? [],
    ...(source.opensearch ? { opensearch: source.opensearch } : {}),
    ...(source.bedrock ? { bedrock: source.bedrock } : {}),
    apiRoutes: source.apiRoutes ?? [],
    sagemakerEndpoints: source.sagemakerEndpoints ?? [],
    dynamodbTables: source.dynamodbTables ?? []
  });
};

export function servicesOf(raw: Record<string, boolean> | Partial<Record<AwsService, boolean>> | null | undefined): Record<AwsService, boolean> {
  const out = {} as Record<AwsService, boolean>;
  for (const service of AWS_SERVICES) out[service] = Boolean(raw?.[service]);
  return out;
}

function assertAllowlistComplete(services: Record<AwsService, boolean>, allowlist: AwsAllowlist): void {
  const missing: string[] = [];
  if (services.s3 && !allowlist.buckets.length) missing.push("un bucket con su prefijo");
  if (services.opensearch && !allowlist.opensearch) missing.push("un dominio e índice de OpenSearch");
  if (services.bedrock && !allowlist.bedrock) missing.push("un modelo de Bedrock");
  if ((services.apigw || services.lambda) && !allowlist.apiRoutes.length) missing.push("una ruta de API Gateway con su función Lambda");
  if (services.sagemaker && !allowlist.sagemakerEndpoints.length) missing.push("un endpoint de SageMaker");
  if (services.dynamodb && !allowlist.dynamodbTables.length) missing.push("una tabla de DynamoDB");
  if (missing.length) {
    throw badRequest("aws_allowlist_incomplete", `Falta ${missing.join(", ")} en la lista permitida de esa conexión.`);
  }
  if ((services.apigw || services.lambda) && !allowlist.apiRoutes.some((route) => route.key === DEFAULT_API_ROUTE_KEY)) {
    throw badRequest("aws_route_key_missing", `La ruta del flujo tiene que usar la clave «${DEFAULT_API_ROUTE_KEY}».`);
  }
}

const toDto = (row: AwsConnectionRow, hasBootstrap: boolean): AwsConnectionDto => ({
  id: row.id,
  name: row.name,
  region: row.region,
  roleArn: row.role_arn,
  externalId: row.external_id,
  enabled: row.enabled,
  services: servicesOf(row.services),
  allowlist: normalizeAllowlist(row.allowlist as Partial<AwsAllowlistInput>),
  bootstrapSecret: row.bootstrap_secret,
  hasBootstrap,
  principalArn: row.principal_arn,
  accountId: /^arn:aws:iam::(\d{12}):/.exec(row.role_arn)?.[1] ?? "",
  lastTest: row.last_test,
  createdAt: new Date(row.created_at).toISOString(),
  updatedAt: new Date(row.updated_at).toISOString()
});

export async function findConnection(q: Queryable, orgId: string, id: string): Promise<AwsConnectionRow | undefined> {
  if (!isUuid(id)) return undefined;
  const [row] = await q.query<AwsConnectionRow>("SELECT * FROM aws_connection WHERE id = $1 AND org_id = $2", [id, orgId]);
  return row;
}

export async function requireConnection(q: Queryable, orgId: string, id: string): Promise<AwsConnectionRow> {
  const row = await findConnection(q, orgId, id);
  if (!row) throw notFound("No encontramos esa conexión de AWS.");
  return row;
}

const storedSecretNames = async (q: Queryable, orgId: string): Promise<Set<string>> => {
  const rows = await q.query<{ name: string }>("SELECT name FROM vault_secret WHERE org_id = $1", [orgId]);
  return new Set(rows.map((row) => row.name));
};

export async function listConnections(q: Queryable, actor: Actor): Promise<AwsConnectionDto[]> {
  await requireAwsAdmin(q, actor);
  const rows = await q.query<AwsConnectionRow>("SELECT * FROM aws_connection WHERE org_id = $1 ORDER BY name", [actor.orgId]);
  const stored = await storedSecretNames(q, actor.orgId);
  return rows.map((row) => toDto(row, stored.has(row.bootstrap_secret)));
}

const newExternalId = (): string => `agora-${newId().replace(/-/g, "").slice(0, 22)}`;

export async function createConnection(
  runtime: AwsRuntime,
  actor: Actor,
  input: unknown
): Promise<{ connection: AwsConnectionDto; policies: PolicyView }> {
  await requireAwsAdmin(runtime.db, actor);
  const parsed = connectionInput.parse(input);
  const allowlist = normalizeAllowlist(parsed.allowlist);
  const services = servicesOf(parsed.services);
  assertAllowlistComplete(services, allowlist);
  if (!parsed.bootstrap) throw badRequest("aws_bootstrap_required", "Cargá la credencial del principal de Ágora que va a asumir el rol.");
  parseBootstrap(parsed.bootstrap);

  const [taken] = await runtime.db.query<{ id: string }>(
    "SELECT id FROM aws_connection WHERE org_id = $1 AND lower(name) = lower($2)", [actor.orgId, parsed.name]
  );
  if (taken) throw conflict("aws_connection_name_taken", "Ya hay una conexión de AWS con ese nombre.");

  const id = newId();
  const bootstrapSecret = `aws.${id}.bootstrap`;
  await runtime.db.query(
    `INSERT INTO aws_connection (id, org_id, name, region, role_arn, external_id, bootstrap_secret, enabled, services, allowlist, created_by_type, created_by_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::jsonb, $11, $12)`,
    [id, actor.orgId, parsed.name, parsed.region, parsed.roleArn, newExternalId(), bootstrapSecret,
      parsed.enabled ?? true, json(services), json(allowlist), actor.principal.type, actor.principal.id]
  );
  try {
    await vaultOf(runtime).put(runtime.db, actor, bootstrapSecret, parsed.bootstrap,
      `Bootstrap del conector AWS «${parsed.name}» (ExternalId propio de la conexión)`);
  } catch (error) {
    await runtime.db.query("DELETE FROM aws_connection WHERE id = $1 AND org_id = $2", [id, actor.orgId]);
    throw error;
  }
  const row = await requireConnection(runtime.db, actor.orgId, id);
  return { connection: toDto(row, true), policies: policyView(row, allowlist) };
}

export async function updateConnection(
  runtime: AwsRuntime,
  actor: Actor,
  id: string,
  input: unknown
): Promise<{ connection: AwsConnectionDto; policies: PolicyView }> {
  await requireAwsAdmin(runtime.db, actor);
  const current = await requireConnection(runtime.db, actor.orgId, id);
  const parsed = connectionUpdateInput.parse(input);
  const allowlist = normalizeAllowlist(parsed.allowlist ?? (current.allowlist as Partial<AwsAllowlistInput>));
  const services = parsed.services ? servicesOf(parsed.services) : servicesOf(current.services);
  assertAllowlistComplete(services, allowlist);
  if (parsed.bootstrap) parseBootstrap(parsed.bootstrap);

  const name = parsed.name ?? current.name;
  if (name.toLowerCase() !== current.name.toLowerCase()) {
    const [taken] = await runtime.db.query<{ id: string }>(
      "SELECT id FROM aws_connection WHERE org_id = $1 AND lower(name) = lower($2) AND id <> $3", [actor.orgId, name, current.id]
    );
    if (taken) throw conflict("aws_connection_name_taken", "Ya hay una conexión de AWS con ese nombre.");
  }
  await runtime.db.query(
    `UPDATE aws_connection SET name = $3, region = $4, role_arn = $5, enabled = $6, services = $7::jsonb, allowlist = $8::jsonb, updated_at = now()
      WHERE id = $1 AND org_id = $2`,
    [current.id, actor.orgId, name, parsed.region ?? current.region, parsed.roleArn ?? current.role_arn,
      parsed.enabled ?? current.enabled, json(services), json(allowlist)]
  );
  if (parsed.bootstrap) {
    await vaultOf(runtime).put(runtime.db, actor, current.bootstrap_secret, parsed.bootstrap,
      `Bootstrap del conector AWS «${name}» (ExternalId propio de la conexión)`);
  }
  const row = await requireConnection(runtime.db, actor.orgId, current.id);
  return { connection: toDto(row, true), policies: policyView(row, allowlist) };
}

export async function setConnectionEnabled(runtime: AwsRuntime, actor: Actor, id: string, enabled: boolean): Promise<AwsConnectionDto> {
  await requireAwsAdmin(runtime.db, actor);
  const current = await requireConnection(runtime.db, actor.orgId, id);
  await runtime.db.query("UPDATE aws_connection SET enabled = $3, updated_at = now() WHERE id = $1 AND org_id = $2",
    [current.id, actor.orgId, enabled]);
  const stored = await storedSecretNames(runtime.db, actor.orgId);
  return toDto({ ...current, enabled }, stored.has(current.bootstrap_secret));
}

export async function connectionPolicies(q: Queryable, actor: Actor, id: string): Promise<PolicyView> {
  await requireAwsAdmin(q, actor);
  const row = await requireConnection(q, actor.orgId, id);
  return policyView(row, normalizeAllowlist(row.allowlist as Partial<AwsAllowlistInput>));
}

// --- Prueba de conexión -----------------------------------------------------------

const checkFor = (service: AwsService, connected: boolean): AwsServiceCheck => ({
  service,
  status: connected ? "conectado" : "configurado, sin verificar",
  verified: connected,
  detail: connected
    ? "La prueba funcional confirmó el acceso al recurso autorizado."
    : "La prueba de bajo impacto verificó el rol, no el acceso a cada recurso. Usá la prueba funcional aparte."
});

export const probeScope = (runtime: AwsRuntime, actor: Actor): AwsScope => ({
  db: runtime.db, env: runtime.env, orgId: actor.orgId, roomId: null, runId: null,
  correlationId: `aws-probe-${newId()}`, principal: actor.principal
});

/** Prueba de bajo impacto: identidad del principal de Ágora y AssumeRole. No escribe ni infiere. */
export async function testConnection(runtime: AwsRuntime, actor: Actor, id: string): Promise<AwsTestSummary> {
  await requireAwsAdmin(runtime.db, actor);
  const row = await requireConnection(runtime.db, actor.orgId, id);
  const services = servicesOf(row.services);
  const bootstrap = await vaultOf(runtime).reveal(runtime.db, actor.orgId, row.bootstrap_secret);
  const started = Date.now();
  let principalArn: string | null = null;
  let accountId: string | null = null;
  let failure: { code: string; message: string } | undefined;

  try {
    const identity = await awsCall({
      service: "sts",
      region: row.region,
      method: "POST",
      host: `sts.${row.region}.amazonaws.com`,
      path: "/",
      headers: { "content-type": "application/x-www-form-urlencoded; charset=utf-8" },
      body: new URLSearchParams({ Action: "GetCallerIdentity", Version: "2011-06-15" }).toString(),
      credentials: parseBootstrap(bootstrap),
      operation: "sts.GetCallerIdentity",
      timeoutMs: 15_000
    });
    if (identity.status !== 200) throw awsFailure(identity.status, "sts.GetCallerIdentity", identity.body);
    principalArn = xmlTag(identity.body, "Arn") ?? null;
    accountId = xmlTag(identity.body, "Account") ?? null;
    // Asumir el rol prueba la política de confianza y el ExternalId. No escribe nada.
    await assumeRole({
      region: row.region, roleArn: row.role_arn, externalId: row.external_id,
      bootstrap, sessionName: "agora-test", force: true
    });
  } catch (error) {
    failure = error instanceof AppError
      ? { code: error.code, message: error.message }
      : { code: "aws_test_failed", message: error instanceof Error ? error.message.slice(0, 200) : "La prueba falló." };
  }

  const summary: AwsTestSummary = {
    ok: !failure,
    at: new Date().toISOString(),
    latencyMs: Date.now() - started,
    principalArn,
    accountId,
    services: AWS_SERVICES.filter((service) => services[service]).map((service) => checkFor(service, false)),
    ...(failure ? { error: failure } : {})
  };
  await runtime.db.query(
    "UPDATE aws_connection SET principal_arn = coalesce($3, principal_arn), last_test = $2::jsonb, updated_at = now() WHERE id = $1 AND org_id = $4",
    [row.id, json(summary), principalArn, actor.orgId]
  );
  return summary;
}

export interface ProbeResult {
  service: AwsService;
  ok: boolean;
  verified: boolean;
  status: AwsServiceCheck["status"];
  detail: string;
  code?: string;
}

/**
 * Prueba funcional explícita: sólo lecturas de bajo impacto. Bedrock, API Gateway y
 * Lambda no se prueban acá porque ejecutan inferencia o una ruta; quedan configurados,
 * sin verificar, y se prueban en la puesta en marcha.
 */
export async function probeConnection(runtime: AwsRuntime, actor: Actor, id: string, service: AwsService): Promise<ProbeResult> {
  await requireAwsAdmin(runtime.db, actor);
  const row = await requireConnection(runtime.db, actor.orgId, id);
  const services = servicesOf(row.services);
  if (!services[service]) throw badRequest("aws_service_disabled", `El servicio «${serviceLabels[service]}» no está habilitado en la conexión.`);
  const allowlist = normalizeAllowlist(row.allowlist as Partial<AwsAllowlistInput>);

  if (service === "bedrock" || service === "apigw" || service === "lambda") {
    return {
      service, ok: false, verified: false, status: "configurado, sin verificar",
      detail: `La prueba funcional de ${serviceLabels[service]} ejecuta inferencia o una ruta. Se hace en la puesta en marcha, con aprobación de costos.`
    };
  }

  const scope = probeScope(runtime, actor);
  try {
    const bootstrap = await vaultOf(runtime).reveal(runtime.db, actor.orgId, row.bootstrap_secret);
    const session = await assumeRole({ region: row.region, roleArn: row.role_arn, externalId: row.external_id, bootstrap, sessionName: "agora-probe" });
    const result = service === "s3"
      ? await headScenario(scope, row, allowlist, session, demoObjectKey(allowlist).objectKey)
      : service === "opensearch"
        ? await pingIndex(scope, row, allowlist, session)
        : await describeTable(scope, row, allowlist, session);
    const check: AwsServiceCheck = { service, status: "conectado", verified: true, detail: result.detail };
    await mergeServiceCheck(runtime.db, row, check);
    return { service, ok: true, verified: true, status: check.status, detail: result.detail };
  } catch (error) {
    const code = error instanceof AppError ? error.code : "aws_probe_failed";
    const detail = error instanceof Error ? error.message.slice(0, 300) : "La prueba funcional falló.";
    await mergeServiceCheck(runtime.db, row, { service, status: "error", verified: false, detail });
    return { service, ok: false, verified: false, status: "error", detail, code };
  }
}

async function mergeServiceCheck(q: Queryable, row: AwsConnectionRow, check: AwsServiceCheck): Promise<void> {
  const current = row.last_test;
  const services = (current?.services ?? []).filter((item) => item.service !== check.service);
  services.push(check);
  const summary: AwsTestSummary = {
    ok: current?.ok ?? true,
    at: new Date().toISOString(),
    latencyMs: current?.latencyMs ?? 0,
    principalArn: current?.principalArn ?? row.principal_arn,
    accountId: current?.accountId ?? null,
    services,
    ...(current?.error ? { error: current.error } : {})
  };
  await q.query("UPDATE aws_connection SET last_test = $2::jsonb, updated_at = now() WHERE id = $1", [row.id, json(summary)]);
  row.last_test = summary;
}

// --- Salas y capacidades -----------------------------------------------------------

export interface AwsGrantDto {
  connectionId: string;
  services: AwsService[];
  agentIds: string[];
}

export interface AwsRunDto {
  id: string;
  roomId: string;
  connectionId: string;
  correlationId: string;
  status: AwsRunStatus;
  steps: AwsRunStep[];
  result: Record<string, unknown> | null;
  error: { code: string; message: string } | null;
  createdBy: { type: string; id: string } | null;
  createdAt: string;
  updatedAt: string;
}

export const toRunDto = (row: AwsRunRow): AwsRunDto => ({
  id: row.id,
  roomId: row.room_id,
  connectionId: row.connection_id,
  correlationId: row.correlation_id,
  status: row.status,
  steps: row.steps ?? [],
  result: row.result,
  error: row.error,
  createdBy: row.created_by_type && row.created_by_id ? { type: row.created_by_type, id: row.created_by_id } : null,
  createdAt: new Date(row.created_at).toISOString(),
  updatedAt: new Date(row.updated_at).toISOString()
});

interface GrantRow {
  room_id: string;
  connection_id: string;
  services: string[];
  agent_ids: string[];
}

const grantFor = async (q: Queryable, roomId: string, connectionId: string): Promise<GrantRow | undefined> => {
  const [row] = await q.query<GrantRow>("SELECT * FROM aws_room_grant WHERE room_id = $1 AND connection_id = $2", [roomId, connectionId]);
  return row;
};

export async function roomAwsView(q: Queryable, actor: Actor, roomId: string) {
  const { room, role } = await requireRoomAccess(q, actor, roomId);
  const grants = await q.query<GrantRow>("SELECT * FROM aws_room_grant WHERE room_id = $1", [room.id]);
  const granted = new Set(grants.map((grant) => grant.connection_id));
  const allConnections = await q.query<AwsConnectionRow>("SELECT * FROM aws_connection WHERE org_id = $1 ORDER BY name", [actor.orgId]);
  // Quien puede asignar ve todas las conexiones de la organización; el resto,
  // sólo las que esta sala tiene asignadas.
  const canAssign = role === "owner" || role === "editor";
  const connections = canAssign ? allConnections : allConnections.filter((row) => granted.has(row.id));
  const tools = await q.query<{ tool_id: string; enabled: boolean }>(
    "SELECT tool_id, enabled FROM room_tool_setting WHERE room_id = $1 AND tool_id LIKE 'aws.%'", [room.id]
  );
  const runs = await q.query<AwsRunRow>("SELECT * FROM aws_run WHERE room_id = $1 ORDER BY created_at DESC LIMIT 20", [room.id]);
  const byConnection = new Map(grants.map((grant) => [grant.connection_id, grant]));
  return {
    roomId: room.id,
    connections: connections.map((row) => {
      const allowlist = normalizeAllowlist(row.allowlist as Partial<AwsAllowlistInput>);
      const grant = byConnection.get(row.id);
      return {
        id: row.id,
        name: row.name,
        region: row.region,
        enabled: row.enabled,
        services: servicesOf(row.services),
        resources: {
          bucket: allowlist.buckets[0]?.name ?? null,
          prefixes: allowlist.buckets.flatMap((bucket) => bucket.prefixes),
          index: allowlist.opensearch?.index ?? null,
          domain: allowlist.opensearch?.domainName ?? null,
          model: allowlist.bedrock?.modelId ?? null,
          table: allowlist.dynamodbTables[0] ?? null,
          endpoint: allowlist.sagemakerEndpoints[0] ?? null,
          route: allowlist.apiRoutes.find((route) => route.key === DEFAULT_API_ROUTE_KEY)?.path ?? null,
          lambda: allowlist.apiRoutes.find((route) => route.key === DEFAULT_API_ROUTE_KEY)?.lambdaFunction ?? null
        },
        grant: grant ? { services: grant.services as AwsService[], agentIds: grant.agent_ids } : null
      };
    }),
    tools: tools.map((row) => ({ id: row.tool_id, enabled: row.enabled })),
    runs: runs.map(toRunDto)
  };
}

export async function setRoomGrant(runtime: AwsRuntime, actor: Actor, roomId: string, input: unknown) {
  const parsed = grantInput.parse(input);
  return runtime.db.tx(async (q) => {
    const { room } = await requireRoomAccess(q, actor, roomId, "manage");
    if (actor.principal.type !== "human") throw forbidden("Sólo una persona puede asignar capacidades de AWS en la sala.");
    const connection = await requireConnection(q, actor.orgId, parsed.connectionId);
    const enabled = servicesOf(connection.services);
    for (const service of parsed.services) {
      if (!enabled[service]) throw badRequest("aws_service_disabled", `El servicio «${serviceLabels[service]}» no está habilitado en la conexión.`);
    }
    for (const agentId of parsed.agentIds ?? []) {
      const [member] = await q.query(
        "SELECT 1 FROM room_membership WHERE room_id = $1 AND principal_type = 'agent' AND principal_id = $2", [room.id, agentId]
      );
      if (!member) throw badRequest("aws_agent_not_in_room", "Uno de los agentes elegidos no pertenece a la sala.");
    }
    await q.query(
      `INSERT INTO aws_room_grant (room_id, connection_id, services, agent_ids, updated_by_type, updated_by_id)
       VALUES ($1, $2, $3::text[], $4::uuid[], $5, $6)
       ON CONFLICT (room_id, connection_id) DO UPDATE SET
         services = EXCLUDED.services, agent_ids = EXCLUDED.agent_ids,
         updated_by_type = EXCLUDED.updated_by_type, updated_by_id = EXCLUDED.updated_by_id, updated_at = now()`,
      [room.id, connection.id, parsed.services, parsed.agentIds ?? [], actor.principal.type, actor.principal.id]
    );
    await syncRoomAwsTools(q, room.id, actor);
    await emit(q, {
      orgId: actor.orgId, roomId: room.id, type: "aws.grant_updated",
      payload: { connectionId: connection.id, services: parsed.services, agentIds: parsed.agentIds ?? [] },
      actor: actor.principal
    });
    return roomAwsView(q, actor, room.id);
  });
}

/**
 * Habilita en la sala las tools de los servicios asignados y deja en su config los
 * secretos de bootstrap que la sala tiene permitido leer. Sigue siendo deshabilitable
 * desde Tools: la asignación no saltea la decisión de la sala.
 */
async function syncRoomAwsTools(q: Queryable, roomId: string, actor: Actor): Promise<void> {
  const grants = await q.query<GrantRow>("SELECT * FROM aws_room_grant WHERE room_id = $1", [roomId]);
  const connectionIds = grants.map((grant) => grant.connection_id);
  const connections = connectionIds.length
    ? await q.query<{ id: string; bootstrap_secret: string }>("SELECT id, bootstrap_secret FROM aws_connection WHERE id = ANY($1::uuid[])", [connectionIds])
    : [];
  const secrets = [...new Set(connections.map((row) => row.bootstrap_secret))];
  const services = new Set(grants.flatMap((grant) => grant.services as AwsService[]));
  const toolIds = [...new Set([...services].flatMap((service) => SERVICE_TOOL_IDS[service]))];
  for (const toolId of toolIds) {
    const tool = getTool(toolId);
    if (!tool) continue;
    await q.query(
      `INSERT INTO room_tool_setting (room_id, tool_id, enabled, requires_approval, config, updated_by_type, updated_by_id)
       VALUES ($1, $2, true, $3, $4::jsonb, $5, $6)
       ON CONFLICT (room_id, tool_id) DO UPDATE SET
         enabled = true, config = EXCLUDED.config,
         updated_by_type = EXCLUDED.updated_by_type, updated_by_id = EXCLUDED.updated_by_id, updated_at = now()`,
      [roomId, toolId, defaultRequiresApproval(tool), json({ allowedSecrets: secrets }), actor.principal.type, actor.principal.id]
    );
  }
  // Las tools restantes del conector no asignadas quedan apagadas (si la sala las
  // había encendido a mano); si no tienen fila, ya están apagadas por defecto.
  for (const toolId of AWS_TOOL_IDS) {
    if (toolIds.includes(toolId)) continue;
    await q.query(
      `UPDATE room_tool_setting SET enabled = false, updated_by_type = $3, updated_by_id = $4, updated_at = now()
       WHERE room_id = $1 AND tool_id = $2 AND enabled`,
      [roomId, toolId, actor.principal.type, actor.principal.id]
    );
  }
}

// --- Corridas -----------------------------------------------------------------------

export interface CreateRunInput {
  connectionId: string;
  requestKey: string;
}

export async function createRun(runtime: AwsRuntime, actor: Actor, roomId: string, input: CreateRunInput) {
  return runtime.db.tx(async (q) => {
    const { room } = await requireRoomAccess(q, actor, roomId, "write");
    const connection = await requireConnection(q, actor.orgId, input.connectionId);
    if (!connection.enabled) {
      throw conflict("aws_connector_disabled", "El conector AWS está deshabilitado: no admite ejecuciones nuevas.");
    }
    const grant = await grantFor(q, room.id, connection.id);
    if (!grant) throw forbidden("La sala no tiene asignado este conector de AWS.");
    if (actor.principal.type === "agent" && grant.agent_ids.length && !grant.agent_ids.includes(actor.principal.id)) {
      throw forbidden("Este agente no tiene asignado el conector en la sala.");
    }
    const enabled = servicesOf(connection.services);
    const missing = RUN_SERVICES.filter((service) => !enabled[service] || !grant.services.includes(service));
    if (missing.length) {
      throw conflict("aws_service_not_granted",
        `Faltan servicios habilitados y asignados a la sala: ${missing.map((service) => serviceLabels[service]).join(", ")}.`);
    }

    const id = newId();
    const correlationId = `aws-${id}`;
    const [row] = await q.query<AwsRunRow>(
      `INSERT INTO aws_run (id, org_id, room_id, connection_id, request_key, correlation_id, status, created_by_type, created_by_id)
       VALUES ($1, $2, $3, $4, $5, $6, 'queued', $7, $8)
       ON CONFLICT (room_id, request_key) DO NOTHING RETURNING *`,
      [id, actor.orgId, room.id, connection.id, input.requestKey, correlationId, actor.principal.type, actor.principal.id]
    );
    if (!row) {
      const [existing] = await q.query<AwsRunRow>("SELECT * FROM aws_run WHERE room_id = $1 AND request_key = $2", [room.id, input.requestKey]);
      if (!existing) throw conflict("aws_run_conflict", "No pudimos confirmar la corrida. Probá de nuevo.");
      const [job] = await q.query<{ id: string }>("SELECT id FROM job WHERE org_id = $1 AND kind = 'aws.simulation_return' AND idempotency_key = $2",
        [actor.orgId, `aws:${existing.id}`]);
      return { run: toRunDto(existing), jobId: job?.id ?? null, replayed: true };
    }
    const { job } = await enqueueTx(q, {
      orgId: actor.orgId,
      kind: "aws.simulation_return",
      idempotencyKey: `aws:${row.id}`,
      roomId: room.id,
      payload: { runId: row.id },
      createdBy: actor.principal
    });
    await emit(q, { orgId: actor.orgId, roomId: room.id, type: "aws.run_updated", payload: { run: toRunDto(row) }, actor: actor.principal });
    return { run: toRunDto(row), jobId: job.id, replayed: false };
  });
}

export async function findRun(q: Queryable, orgId: string, runId: string): Promise<AwsRunRow | undefined> {
  if (!isUuid(runId)) return undefined;
  const [row] = await q.query<AwsRunRow>("SELECT * FROM aws_run WHERE id = $1 AND org_id = $2", [runId, orgId]);
  return row;
}

export async function requireRun(q: Queryable, orgId: string, runId: string): Promise<AwsRunRow> {
  const row = await findRun(q, orgId, runId);
  if (!row) throw notFound("No encontramos esa corrida de AWS.");
  return row;
}

export async function getRun(q: Queryable, actor: Actor, roomId: string, runId: string): Promise<{ run: AwsRunDto; audit: AwsAuditEntry[] }> {
  const { room } = await requireRoomAccess(q, actor, roomId);
  const row = await requireRun(q, actor.orgId, runId);
  if (row.room_id !== room.id) throw notFound("No encontramos esa corrida de AWS.");
  return { run: toRunDto(row), audit: await listAwsAudit(q, actor.orgId, row.id) };
}

export async function saveRunSteps(q: Queryable, runId: string, steps: AwsRunStep[], status?: AwsRunStatus): Promise<void> {
  await q.query(
    "UPDATE aws_run SET steps = $2::jsonb, status = coalesce($3, status), updated_at = now() WHERE id = $1",
    [runId, json(steps), status ?? null]
  );
}

export async function finishRun(
  q: Queryable,
  run: AwsRunRow,
  outcome: { status: AwsRunStatus; steps: AwsRunStep[]; result?: Record<string, unknown> | null; error?: { code: string; message: string } | null }
): Promise<AwsRunDto> {
  const [row] = await q.query<AwsRunRow>(
    `UPDATE aws_run SET status = $2, steps = $3::jsonb, result = $4::jsonb, error = $5::jsonb, updated_at = now()
      WHERE id = $1 RETURNING *`,
    [run.id, outcome.status, json(outcome.steps), json(outcome.result ?? null), json(outcome.error ?? null)]
  );
  const dto = toRunDto(row ?? run);
  await emit(q, {
    orgId: run.org_id, roomId: run.room_id, type: "aws.run_updated", payload: { run: dto },
    actor: run.created_by_type === "agent" && run.created_by_id
      ? { type: "agent", id: run.created_by_id }
      : { type: "human", id: run.created_by_id ?? run.id }
  });
  return dto;
}

/** Verificación de capacidad de un agente/persona sobre un servicio de la conexión. */
export async function assertServiceGrant(
  q: Queryable,
  input: { orgId: string; roomId: string; connectionId: string; service: AwsService; principal: { type: "human" | "agent"; id: string } }
): Promise<void> {
  const grant = await grantFor(q, input.roomId, input.connectionId);
  if (!grant) throw forbidden("La sala no tiene asignado este conector de AWS.");
  if (!grant.services.includes(input.service)) {
    throw forbidden(`La sala no tiene asignado el servicio «${serviceLabels[input.service]}».`);
  }
  if (input.principal.type === "agent" && grant.agent_ids.length && !grant.agent_ids.includes(input.principal.id)) {
    throw forbidden("Este agente no tiene asignado el conector en la sala.");
  }
}
