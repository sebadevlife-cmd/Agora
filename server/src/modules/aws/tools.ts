import { z } from "zod";
import { AppError, notFound } from "../../lib/errors.ts";
import { registerTool, type ToolContext } from "../tools/registry.ts";
import { assertServiceGrant, findConnection, findRun, normalizeAllowlist } from "./service.ts";
import { assumeRole } from "./sts.ts";
import { type AwsService } from "./schema.ts";
import { DEMO_RUBRIC_QUERY, demoObjectKey } from "./demo.ts";
import { readScenario } from "./adapters/s3.ts";
import { searchRubric } from "./adapters/opensearch.ts";
import { draftReturn } from "./adapters/bedrock.ts";
import { invokeNormalize } from "./adapters/apigw.ts";
import { readRecord } from "./adapters/dynamodb.ts";
import type { AwsAllowlist, AwsConnectionRow, AwsRunRow, AwsScope, AwsSession } from "./types.ts";

// Tools del conector. Ninguna se habilita sola: la sala las enciende al asignar
// capacidades. El input no acepta destinos de AWS (bucket, ARN, ruta, índice,
// tabla, región): todo sale de la lista permitida de la conexión.

const referenceSchema = z.object({
  ref: z.string().min(1).max(300),
  title: z.string().max(300),
  excerpt: z.string().max(2_000)
});

const baseArgs = z.object({ connectionId: z.uuid(), runId: z.uuid() }).strict();

const scenarioSchema = z.object({
  id: z.string().min(1).max(200),
  title: z.string().min(1).max(300),
  summary: z.string().max(4_000),
  transcript: z.array(z.object({ speaker: z.string().max(80), text: z.string().max(2_000) })).max(200),
  facts: z.array(z.string().max(1_000)).max(50)
});

interface Prepared {
  connection: AwsConnectionRow;
  run: AwsRunRow;
  allowlist: AwsAllowlist;
  session: AwsSession;
  scope: AwsScope;
}

async function prepare(ctx: ToolContext, connectionId: string, runId: string, services: AwsService[]): Promise<Prepared> {
  const connection = await findConnection(ctx.db, ctx.actor.orgId, connectionId);
  if (!connection) throw notFound("No encontramos esa conexión de AWS.");
  const run = await findRun(ctx.db, ctx.actor.orgId, runId);
  if (!run || run.room_id !== ctx.roomId) throw notFound("No encontramos esa corrida de AWS en la sala.");
  if (run.connection_id !== connection.id) {
    throw new AppError(400, "aws_run_mismatch", "La corrida pertenece a otra conexión de AWS.");
  }
  for (const service of services) {
    await assertServiceGrant(ctx.db, {
      orgId: ctx.actor.orgId, roomId: ctx.roomId, connectionId: connection.id, service, principal: ctx.actor.principal
    });
  }
  const bootstrap = await ctx.secret(connection.bootstrap_secret);
  const session = await assumeRole({
    region: connection.region,
    roleArn: connection.role_arn,
    externalId: connection.external_id,
    bootstrap,
    sessionName: `agora-${ctx.job?.id ?? "tool"}`
  });
  return {
    connection,
    run,
    allowlist: normalizeAllowlist(connection.allowlist),
    session,
    scope: {
      db: ctx.db,
      env: ctx.env,
      orgId: ctx.actor.orgId,
      roomId: ctx.roomId,
      runId: run.id,
      correlationId: run.correlation_id,
      principal: ctx.actor.principal
    }
  };
}

registerTool({
  id: "aws.scenario_read",
  name: "Leer el escenario de la simulación",
  description:
    "Lee el escenario sintético desde el prefijo privado autorizado de S3. No acepta bucket ni clave: la conexión define el objeto permitido. " +
    "Devuelve el escenario con sus hechos observados.",
  category: "aws",
  risk: "read",
  defaultEnabled: false,
  secrets: "room-config",
  input: baseArgs,
  async handler(input, ctx) {
    const prepared = await prepare(ctx, input.connectionId, input.runId, ["s3"]);
    const { objectKey } = demoObjectKey(prepared.allowlist);
    if (!objectKey) throw new AppError(400, "aws_allowlist_incomplete", "La conexión no tiene un prefijo de S3 autorizado.");
    const scenario = await readScenario(prepared.scope, prepared.connection, prepared.allowlist, prepared.session, objectKey);
    return {
      data: { scenario: { id: scenario.id, title: scenario.title, summary: scenario.summary, transcript: scenario.transcript, facts: scenario.facts }, objectKey: scenario.objectKey },
      summary: `Leí el escenario «${scenario.title}» del prefijo autorizado.`
    };
  }
});

registerTool({
  id: "aws.rubric_search",
  name: "Buscar fragmentos de la rúbrica",
  description:
    "Busca por texto en el índice autorizado de OpenSearch y devuelve referencias con su id. No acepta índice: sale de la conexión.",
  category: "aws",
  risk: "read",
  defaultEnabled: false,
  secrets: "room-config",
  input: baseArgs.extend({ query: z.string().trim().min(3).max(200).optional() }),
  async handler(input, ctx) {
    const prepared = await prepare(ctx, input.connectionId, input.runId, ["opensearch"]);
    const result = await searchRubric(prepared.scope, prepared.connection, prepared.allowlist, prepared.session,
      input.query ?? DEMO_RUBRIC_QUERY);
    if (!result.references.length) {
      throw new AppError(409, "aws_rubric_empty", "El índice autorizado no devolvió fragmentos para esa búsqueda.");
    }
    return {
      data: { index: result.index, references: result.references },
      summary: `Encontré ${result.references.length} fragmento(s) de la rúbrica en el índice autorizado.`
    };
  }
});

registerTool({
  id: "aws.return_draft",
  name: "Redactar la devolución con Bedrock",
  description:
    "Redacta la devolución con Converse de Bedrock usando sólo el escenario y las referencias de la rúbrica. Modelo y región salen de la conexión; " +
    "sin fallback a otro proveedor. Pide aprobación porque ejecuta inferencia.",
  category: "aws",
  risk: "external",
  defaultEnabled: false,
  defaultRequiresApproval: true,
  secrets: "room-config",
  input: baseArgs.extend({
    scenario: scenarioSchema.optional(),
    references: z.array(referenceSchema).max(20).optional()
  }),
  async handler(input, ctx) {
    const prepared = await prepare(ctx, input.connectionId, input.runId, ["bedrock", "s3"]);
    let scenario = input.scenario;
    if (!scenario) {
      const { objectKey } = demoObjectKey(prepared.allowlist);
      if (!objectKey) throw new AppError(400, "aws_allowlist_incomplete", "La conexión no tiene un prefijo de S3 autorizado.");
      const read = await readScenario(prepared.scope, prepared.connection, prepared.allowlist, prepared.session, objectKey);
      scenario = { id: read.id, title: read.title, summary: read.summary, transcript: read.transcript, facts: read.facts };
    }
    const references = input.references ?? [];
    const draft = await draftReturn(prepared.scope, prepared.connection, prepared.allowlist, prepared.session, { scenario, references });
    return {
      data: { draft: { text: draft.text, model: draft.model, provider: draft.provider }, pseudonymized: draft.pseudonymized },
      summary: `Bedrock redactó la devolución con ${draft.model}.`
    };
  }
});

registerTool({
  id: "aws.return_normalize",
  name: "Normalizar y puntuar la devolución",
  description:
    "Llama a la ruta fija de API Gateway con SigV4 (después de la aprobación). La ruta ejecuta la función Lambda que valida el esquema, normaliza la devolución, " +
    "pide el puntaje a SageMaker y guarda el resultado en DynamoDB. No invoca Lambda directamente.",
  category: "aws",
  risk: "external",
  defaultEnabled: false,
  defaultRequiresApproval: true,
  secrets: "room-config",
  input: baseArgs.extend({
    scenarioId: z.string().min(1).max(200),
    draft: z.object({ text: z.string().min(1).max(20_000), references: z.array(referenceSchema).max(20) })
  }),
  async handler(input, ctx) {
    const prepared = await prepare(ctx, input.connectionId, input.runId, ["apigw", "lambda", "sagemaker", "dynamodb"]);
    const normalized = await invokeNormalize(prepared.scope, prepared.connection, prepared.allowlist, prepared.session, {
      runId: prepared.run.id,
      correlationId: prepared.run.correlation_id,
      scenarioId: input.scenarioId,
      draft: { text: input.draft.text, references: input.draft.references }
    });
    return {
      data: normalized,
      summary: normalized.score === null
        ? "La ruta normalizó la devolución sin puntaje (SageMaker no disponible)."
        : `La ruta normalizó la devolución y SageMaker la puntuó con ${normalized.score.toFixed(2)}.`
    };
  }
});

registerTool({
  id: "aws.record_read",
  name: "Leer el registro de la devolución",
  description: "Lee en la tabla autorizada el registro que escribió Lambda (puntaje, estado y metadatos). Sólo lectura, por organización y ejecución.",
  category: "aws",
  risk: "read",
  defaultEnabled: false,
  secrets: "room-config",
  input: baseArgs,
  async handler(input, ctx) {
    const prepared = await prepare(ctx, input.connectionId, input.runId, ["dynamodb"]);
    const record = await readRecord(prepared.scope, prepared.connection, prepared.allowlist, prepared.session, prepared.run.id);
    if (!record) throw new AppError(404, "aws_record_not_found", "La tabla autorizada no tiene el registro de esta corrida.");
    return {
      data: { record },
      summary: `Leí el registro de la corrida: estado ${String(record.status ?? "sin estado")}.`
    };
  }
});
