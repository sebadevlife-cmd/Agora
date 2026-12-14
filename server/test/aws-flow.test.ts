import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { putRecord } from "../src/modules/aws/adapters/dynamodb.ts";
import { readScenario } from "../src/modules/aws/adapters/s3.ts";
import { normalizeAllowlist } from "../src/modules/aws/service.ts";
import { clearAwsSessions, sessionKey } from "../src/modules/aws/sts.ts";
import { setAwsTransport } from "../src/modules/aws/transport.ts";
import type { AwsConnectionRow, AwsScope } from "../src/modules/aws/types.ts";
import { runtimeOf } from "../src/modules/jobs/runtime.ts";
import { executeTool } from "../src/modules/tools/service.ts";
import { createTestContext, type ApiClient, type TestContext } from "./helpers.ts";
import { createAwsConnectionAs, createAwsDouble, grantAws, type AwsDouble } from "./aws-support.ts";

let t: TestContext;
let double: AwsDouble;
let seba: ApiClient;
let julia: ApiClient;
let ana: ApiClient;
let forma: string;
let producto: string;
let connectionId: string;

const rt = () => runtimeOf(t.app.agora);

beforeAll(async () => {
  t = await createTestContext();
  double = createAwsDouble();
  setAwsTransport(double);
  seba = t.as(await t.login("seba"));
  julia = t.as(await t.login("julia"));
  ana = t.as(await t.login("ana"));
  forma = t.seed.rooms.forma!;
  producto = t.seed.rooms.producto!;
  const created = (await createAwsConnectionAs(seba, { name: "Cuenta del flujo" })).json() as { connection: { id: string } };
  connectionId = created.connection.id;
  const granted = await grantAws(t, await t.login("seba"), forma, connectionId);
  expect(granted.statusCode).toBe(200);
});

afterAll(async () => {
  setAwsTransport(null);
  clearAwsSessions();
  await t.close();
});

async function settle(): Promise<void> {
  for (let round = 0; round < 8; round += 1) {
    await rt().queue.drain();
    const pending = (await seba.get(`/rooms/${forma}/approvals?status=pending`)).json().approvals as Array<{ id: string }>;
    if (!pending.length) return;
    for (const approval of pending) {
      expect((await seba.post(`/rooms/${forma}/approvals/${approval.id}/approve`, {})).statusCode).toBe(200);
    }
  }
  await rt().queue.drain();
}

async function startRun(key: string): Promise<{ runId: string; jobId: string; status: number }> {
  const res = await seba.post(`/rooms/${forma}/aws/runs`, { connectionId }, { "idempotency-key": key });
  const body = res.json() as { run?: { id: string }; jobId?: string };
  return { runId: body.run?.id ?? "", jobId: body.jobId ?? "", status: res.statusCode };
}

describe("flujo de la devolución sobre la simulación clínica", () => {
  it("corre las siete capacidades desde el mismo punto de entrada que la UI", async () => {
    const started = await startRun("run-completa");
    expect(started.status).toBe(202);
    expect(started.jobId).not.toBe("");
    await settle();

    const { run, audit } = (await seba.get(`/rooms/${forma}/aws/runs/${started.runId}`)).json();
    expect(run.status).toBe("succeeded");
    expect(run.steps).toHaveLength(5);
    expect(run.steps.map((step: { key: string }) => step.key)).toEqual([
      "aws:s3", "aws:opensearch", "aws:bedrock", "aws:apigw", "aws:dynamodb"
    ]);

    const result = run.result as {
      services: Record<string, unknown>;
      score: number;
      label: string;
      record: { status: string; pk: string; created: boolean };
      normalized: { references: string[] };
      warnings: string[];
      draft: { model: string; text: string };
    };
    expect(result.draft.model).toBe("amazon.nova-lite-v1:0");
    expect(result.score).toBeCloseTo(0.82);
    expect(result.label).toBe("adecuada");
    expect(result.record.status).toBe("scored");
    expect(result.normalized.references).toHaveLength(3);
    expect(result.warnings).toEqual([]);
    expect(result.services).toMatchObject({ bedrock: "amazon.nova-lite-v1:0", sagemaker: 0.82 });

    // Siete capacidades con algo comprobable: S3 leyó, OpenSearch devolvió referencias,
    // Bedrock redactó, API Gateway ejecutó Lambda, Lambda normalizó, SageMaker puntuó
    // y DynamoDB guardó el registro por organización y ejecución.
    const services = new Set(audit.map((entry: { service: string }) => entry.service));
    for (const service of ["s3", "opensearch", "bedrock", "apigw", "sagemaker", "dynamodb"]) {
      expect(services.has(service)).toBe(true);
    }
    for (const entry of audit as Array<{ latencyMs: number; correlationId: string; status: string }>) {
      expect(entry.latencyMs).toBeGreaterThanOrEqual(0);
      expect(entry.correlationId).toBe(run.correlationId);
      expect(entry.status).toBe("ok");
    }
    expect(double.items.size).toBe(1);
    expect([...double.items.keys()][0]).toBe(`${t.seed.orgId}#${started.runId}`);

    // Cada tool aprobada deja su fila de "espera aprobación" y su fila "ok".
    const tools = await t.db.query<{ tool_id: string }>(
      "SELECT DISTINCT tool_id FROM tool_audit WHERE job_id = $1 AND status = 'ok' ORDER BY tool_id", [started.jobId]
    );
    expect(tools.map((row) => row.tool_id)).toEqual([
      "aws.record_read", "aws.return_draft", "aws.return_normalize", "aws.rubric_search", "aws.scenario_read"
    ]);

    const messages = (await seba.get(`/rooms/${forma}/messages?limit=5`)).json().messages as Array<{ text: string }>;
    expect(messages.some((message) => message.text.includes("Preparé la devolución de la simulación clínica"))).toBe(true);
  }, 60_000);

  it("reintentar la misma corrida no duplica el registro", async () => {
    const replayed = await seba.post(`/rooms/${forma}/aws/runs`, { connectionId }, { "idempotency-key": "run-completa" });
    expect(replayed.statusCode).toBe(200);
    const body = replayed.json() as { run: { id: string }; replayed: boolean };
    expect(body.replayed).toBe(true);
    const jobs = await t.db.query("SELECT id FROM job WHERE kind = 'aws.simulation_return' AND payload->>'runId' = $1", [body.run.id]);
    expect(jobs).toHaveLength(1);

    // La escritura condicional de Lambda tampoco duplica si el paso se reintenta.
    const [row] = await t.db.query<AwsConnectionRow>("SELECT * FROM aws_connection WHERE id = $1", [connectionId]);
    const scope: AwsScope = {
      db: t.db, env: rt().env, orgId: t.seed.orgId, roomId: forma, runId: body.run.id,
      correlationId: "prueba-idempotencia", principal: { type: "human", id: t.seed.users.seba! }
    };
    const allowlist = normalizeAllowlist(row!.allowlist);
    const session = {
      credentials: { accessKeyId: "ASIA", secretAccessKey: "x", sessionToken: "y" },
      expiresAt: Date.now() + 60_000,
      assumedRoleArn: row!.role_arn
    };
    const input = { runId: body.run.id, correlationId: "prueba", scenarioId: "sim", status: "scored" as const, score: 0.82, references: 3 };
    const created = await putRecord(scope, row!, allowlist, session, input);
    expect(created.created).toBe(false);
    expect(double.items.size).toBe(1);
    expect(sessionKey(row!.role_arn, row!.external_id)).toContain(row!.role_arn);
  });

  it("el agente no elige destinos de AWS y el prefijo autorizado se respeta", async () => {
    const withDestination = await seba.post(`/rooms/${forma}/aws/runs`,
      { connectionId, bucket: "otro-bucket", region: "eu-west-1" }, { "idempotency-key": "run-destino" });
    expect(withDestination.statusCode).toBe(400);
    expect(withDestination.json().error.code).toBe("validation_error");

    const denied = await executeTool(rt(), {
      toolId: "aws.rubric_search",
      args: { connectionId, runId: "00000000-0000-7000-8000-000000000000", index: "rubricas_privadas" },
      actor: t.actor("seba"),
      roomId: forma
    });
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.error.code).toBe("invalid_args");

    const [row] = await t.db.query<AwsConnectionRow>("SELECT * FROM aws_connection WHERE id = $1", [connectionId]);
    const scope: AwsScope = {
      db: t.db, env: rt().env, orgId: t.seed.orgId, roomId: forma, runId: null,
      correlationId: "prueba-prefijo", principal: { type: "human", id: t.seed.users.seba! }
    };
    const session = {
      credentials: { accessKeyId: "ASIA", secretAccessKey: "x", sessionToken: "y" },
      expiresAt: Date.now() + 60_000,
      assumedRoleArn: row!.role_arn
    };
    await expect(readScenario(scope, row!, normalizeAllowlist(row!.allowlist), session, "otro/lugar.json"))
      .rejects.toMatchObject({ code: "aws_bucket_not_allowed" });
  });

  it("un error parcial de SageMaker deja la devolución sin puntaje y con aviso", async () => {
    double.options.sagemaker = "fail";
    const started = await startRun("run-parcial");
    expect(started.status).toBe(202);
    await settle();
    double.options.sagemaker = "ok";

    const { run } = (await seba.get(`/rooms/${forma}/aws/runs/${started.runId}`)).json();
    expect(run.status).toBe("partial");
    expect(run.result.score).toBeNull();
    expect(run.result.record.status).toBe("unscored");
    expect(run.result.warnings).toHaveLength(1);
    expect(run.result.warnings[0]).toContain("SageMaker");
    expect(run.result.normalized.text.length).toBeGreaterThan(0);
  }, 60_000);

  it("si Bedrock falla la corrida falla y no cae a otro proveedor", async () => {
    double.options.bedrock = "fail";
    const started = await startRun("run-bedrock");
    expect(started.status).toBe(202);
    await settle();
    double.options.bedrock = "ok";

    const { run } = (await seba.get(`/rooms/${forma}/aws/runs/${started.runId}`)).json();
    expect(run.status).toBe("failed");
    expect(run.error.code).toBe("aws_bedrock_failed");
    expect(run.steps.find((step: { key: string }) => step.key === "aws:bedrock").status).toBe("error");
    // Los pasos previos quedan guardados: no se repite S3 ni OpenSearch al reintentar.
    expect(run.steps.find((step: { key: string }) => step.key === "aws:s3").status).toBe("ok");

    const usage = await t.db.query<{ provider_kind: string }>("SELECT provider_kind FROM llm_usage WHERE org_id = $1", [t.seed.orgId]);
    expect(usage.every((row) => row.provider_kind === "bedrock")).toBe(true);
  }, 60_000);

  it("aísla salas y organizaciones, y un agente fuera de la asignación no ejecuta", async () => {
    const noGrant = await seba.post(`/rooms/${producto}/aws/runs`, { connectionId }, { "idempotency-key": "run-sin-grant" });
    expect(noGrant.statusCode).toBe(403);

    const foreign = await ana.get(`/rooms/${forma}/aws/runs/00000000-0000-7000-8000-000000000000`);
    expect(foreign.statusCode).toBe(404);

    const started = await startRun("run-agentes");
    await settle();
    const otherRoom = await seba.get(`/rooms/${producto}/aws/runs/${started.runId}`);
    expect(otherRoom.statusCode).toBe(404);

    // Sólo clara puede disparar el conector en esta sala.
    const cookie = await t.login("seba");
    const restricted = await grantAws(t, cookie, forma, connectionId, { agentIds: [t.seed.agents.clara!] });
    expect(restricted.statusCode).toBe(200);
    const denied = await executeTool(rt(), {
      toolId: "aws.scenario_read",
      args: { connectionId, runId: started.runId },
      actor: t.actor("nico"),
      roomId: forma
    });
    expect(denied.ok).toBe(false);
    if (!denied.ok) {
      expect(denied.error.code).toBe("forbidden");
      expect(denied.error.message).toContain("agente");
    }
    await grantAws(t, cookie, forma, connectionId, { agentIds: [] });
  }, 60_000);

  it("sin transporte la corrida falla visible, no se queda en curso", async () => {
    setAwsTransport(null);
    clearAwsSessions();
    try {
      const started = await startRun("run-sin-transporte");
      expect(started.status).toBe(202);
      await rt().queue.drain();

      const { run } = (await seba.get(`/rooms/${forma}/aws/runs/${started.runId}`)).json();
      expect(run.status).toBe("failed");
      expect(run.error.code).toBe("aws_transport_not_configured");
      expect(run.steps.find((step: { key: string }) => step.key === "aws:s3").errorCode).toBe("aws_transport_not_configured");
    } finally {
      setAwsTransport(double);
      clearAwsSessions();
      double.reset();
    }
  }, 60_000);
});
