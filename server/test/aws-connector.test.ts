import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { clearAwsSessions, rememberAwsSession, sessionKey } from "../src/modules/aws/sts.ts";
import { setAwsTransport } from "../src/modules/aws/transport.ts";
import { createTestContext, type ApiClient, type TestContext } from "./helpers.ts";
import {
  AWS_PRINCIPAL_ARN, AWS_ROLE_ARN, createAwsConnectionAs, createAwsDouble, grantAws, type AwsDouble
} from "./aws-support.ts";

let t: TestContext;
let double: AwsDouble;
let seba: ApiClient;
let julia: ApiClient;
let ana: ApiClient;

beforeAll(async () => {
  t = await createTestContext();
  double = createAwsDouble();
  setAwsTransport(double);
  seba = t.as(await t.login("seba"));
  julia = t.as(await t.login("julia"));
  ana = t.as(await t.login("ana"));
});

afterAll(async () => {
  setAwsTransport(null);
  clearAwsSessions();
  await t.close();
});

describe("alta del conector AWS", () => {
  it("genera un ExternalId propio y la política de confianza lo incluye", async () => {
    const res = await createAwsConnectionAs(seba, { name: "Cuenta clínica" });
    expect(res.statusCode).toBe(201);
    const body = res.json() as {
      connection: { id: string; externalId: string; hasBootstrap: boolean; bootstrapSecret: string };
      policies: {
        trust: { Statement: Array<{ Condition: { StringEquals: Record<string, string> } }> };
        connection: { Statement: Array<{ Action: string[] }> };
        lambdaRole: { Statement: Array<{ Action: string[] }> };
        permissions: Array<{ service: string; grantedTo: string; actions: string[] }>;
      };
    };
    expect(body.connection.externalId).toMatch(/^agora-[a-z0-9]{22}$/);
    expect(body.connection.hasBootstrap).toBe(true);
    expect(body.policies.trust.Statement[0]!.Condition.StringEquals["sts:ExternalId"]).toBe(body.connection.externalId);

    const connectionActions = body.policies.connection.Statement.flatMap((statement) => statement.Action);
    expect(connectionActions).toContain("s3:GetObject");
    expect(connectionActions).toContain("es:ESHttpPost");
    expect(connectionActions).toContain("bedrock:InvokeModel");
    expect(connectionActions).toContain("execute-api:Invoke");
    // Ágora nunca invoca Lambda ni el endpoint de SageMaker: eso es del rol de Lambda.
    expect(connectionActions).not.toContain("lambda:InvokeFunction");
    expect(connectionActions).not.toContain("sagemaker:InvokeEndpoint");

    const lambdaActions = body.policies.lambdaRole.Statement.flatMap((statement) => statement.Action);
    expect(lambdaActions).toContain("sagemaker:InvokeEndpoint");
    expect(lambdaActions).toContain("dynamodb:PutItem");

    const grantedTo = Object.fromEntries(body.policies.permissions.map((permission) => [permission.service, permission.grantedTo]));
    expect(grantedTo).toMatchObject({ s3: "agora", bedrock: "agora", apigw: "agora", lambda: "lambda", sagemaker: "lambda", dynamodb: "lambda" });

    // El secreto queda en la bóveda y nunca vuelve en la respuesta.
    expect(JSON.stringify(body)).not.toContain("clave-secreta-de-prueba");
    const secrets = (await seba.get("/secrets")).json().secrets as Array<{ name: string }>;
    expect(secrets.map((secret) => secret.name)).toContain(body.connection.bootstrapSecret);
  });

  it("sólo la administración gestiona el conector y otra organización no lo ve", async () => {
    const created = (await createAwsConnectionAs(seba, { name: "Cuenta ajena" })).json() as { connection: { id: string } };
    expect((await julia.get("/aws/connections")).statusCode).toBe(403);
    expect((await ana.get(`/aws/connections/${created.connection.id}/policies`)).statusCode).toBe(404);
    expect((await ana.post(`/aws/connections/${created.connection.id}/test`, {})).statusCode).toBe(404);
  });

  it("probar conexión no escribe ni infiere y deja todo configurado, sin verificar", async () => {
    const created = (await createAwsConnectionAs(seba, { name: "Cuenta de prueba" })).json() as { connection: { id: string } };
    double.reset();
    const test = (await seba.post(`/aws/connections/${created.connection.id}/test`, {})).json().test as {
      ok: boolean; principalArn: string; services: Array<{ verified: boolean; status: string }>;
    };
    expect(test.ok).toBe(true);
    expect(test.principalArn).toBe(AWS_PRINCIPAL_ARN);
    expect(test.services).toHaveLength(7);
    for (const service of test.services) {
      expect(service.verified).toBe(false);
      expect(service.status).toBe("configurado, sin verificar");
    }
    const operations = double.calls.map((call) => call.operation);
    expect(operations).toContain("sts.AssumeRole");
    expect(operations.some((operation) => operation.startsWith("s3.") || operation.startsWith("bedrock.") || operation.startsWith("dynamodb."))).toBe(false);
    expect(double.items.size).toBe(0);
  });

  it("la prueba funcional explícita verifica lecturas y deja Bedrock sin verificar", async () => {
    const created = (await createAwsConnectionAs(seba, { name: "Cuenta funcional" })).json() as { connection: { id: string } };
    const id = created.connection.id;
    const s3 = (await seba.post(`/aws/connections/${id}/probe`, { service: "s3" })).json().probe;
    expect(s3).toMatchObject({ service: "s3", ok: true, verified: true, status: "conectado" });
    const search = (await seba.post(`/aws/connections/${id}/probe`, { service: "opensearch" })).json().probe;
    expect(search).toMatchObject({ ok: true, verified: true });
    const table = (await seba.post(`/aws/connections/${id}/probe`, { service: "dynamodb" })).json().probe;
    expect(table).toMatchObject({ ok: true, verified: true });
    const bedrock = (await seba.post(`/aws/connections/${id}/probe`, { service: "bedrock" })).json().probe;
    expect(bedrock).toMatchObject({ ok: false, verified: false, status: "configurado, sin verificar" });
    const refused = await seba.post(`/aws/connections/${id}/probe`, { service: "s3", bucket: "otro" });
    expect(refused.statusCode).toBe(400);
  });

  it("rechaza listas permitidas incompletas o inválidas", async () => {
    const incomplete = await createAwsConnectionAs(seba, { allowlist: {} });
    expect(incomplete.statusCode).toBe(400);
    expect(incomplete.json().error.code).toBe("aws_allowlist_incomplete");

    const badBucket = await createAwsConnectionAs(seba, {
      allowlist: { buckets: [{ name: "Bucket con espacios", prefixes: ["x/"] }] }
    });
    expect(badBucket.statusCode).toBe(400);
    expect(badBucket.json().error.code).toBe("validation_error");

    const badModel = await createAwsConnectionAs(seba, { allowlist: { bedrock: { modelId: "modelo con espacios" } } });
    expect(badModel.statusCode).toBe(400);

    const wrongKey = await createAwsConnectionAs(seba, {
      allowlist: {
        buckets: [{ name: "agora-demo-bucket", prefixes: ["simulaciones/clinica-2026/"] }],
        opensearch: { domainName: "agora-demo-search", index: "rubricas" },
        bedrock: { modelId: "amazon.nova-lite-v1:0" },
        apiRoutes: [{ key: "otra_ruta", apiId: "a1b2c3d4e5", stage: "prod", method: "POST", path: "/normalize", lambdaFunction: "agora-normalize" }],
        sagemakerEndpoints: ["agora-return-scorer"],
        dynamodbTables: ["agora_returns"]
      }
    });
    expect(wrongKey.statusCode).toBe(400);
    expect(wrongKey.json().error.code).toBe("aws_route_key_missing");
  });

  it("las tools del conector arrancan apagadas y se encienden al asignar la sala", async () => {
    const created = (await createAwsConnectionAs(seba, { name: "Cuenta de sala" })).json() as { connection: { id: string } };
    const room = t.seed.rooms.forma!;
    const before = (await seba.get(`/rooms/${room}/tools`)).json().tools as Array<{ id: string; enabled: boolean }>;
    expect(before.filter((tool) => tool.id.startsWith("aws.")).every((tool) => !tool.enabled)).toBe(true);

    const granted = await grantAws(t, await t.login("seba"), room, created.connection.id);
    expect(granted.statusCode).toBe(200);
    const after = (await seba.get(`/rooms/${room}/tools`)).json().tools as Array<{ id: string; enabled: boolean; requiresApproval: boolean }>;
    const awsTools = after.filter((tool) => tool.id.startsWith("aws."));
    expect(awsTools.length).toBe(5);
    expect(awsTools.every((tool) => tool.enabled)).toBe(true);
    expect(awsTools.find((tool) => tool.id === "aws.return_draft")?.requiresApproval).toBe(true);
    expect(awsTools.find((tool) => tool.id === "aws.return_normalize")?.requiresApproval).toBe(true);

    // Sólo el owner asigna capacidades.
    const juliaRoom = (await julia.get(`/rooms/${room}/aws`)).json();
    expect(juliaRoom.connections.some((connection: { id: string }) => connection.id === created.connection.id)).toBe(true);
  });

  it("deshabilitar el conector bloquea las corridas nuevas", async () => {
    const created = (await createAwsConnectionAs(seba, { name: "Cuenta deshabilitada" })).json() as { connection: { id: string } };
    const room = t.seed.rooms.forma!;
    const cookie = await t.login("seba");
    expect((await grantAws(t, cookie, room, created.connection.id)).statusCode).toBe(200);
    expect((await seba.delete(`/aws/connections/${created.connection.id}`)).statusCode).toBe(204);
    const blocked = await seba.post(`/rooms/${room}/aws/runs`, { connectionId: created.connection.id }, { "idempotency-key": "run-disabled" });
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json().error.code).toBe("aws_connector_disabled");
  });

  it("una sesión vencida se renueva y una credencial caducada da un error claro", async () => {
    const created = (await createAwsConnectionAs(seba, { name: "Cuenta vencida" })).json() as {
      connection: { id: string; externalId: string };
    };
    // Sembramos una sesión vencida: la próxima llamada tiene que pedir credenciales nuevas.
    rememberAwsSession(sessionKey(AWS_ROLE_ARN, created.connection.externalId), {
      credentials: { accessKeyId: "ASIAVIEJA", secretAccessKey: "vieja", sessionToken: "vieja" },
      expiresAt: Date.now() - 5_000,
      assumedRoleArn: AWS_ROLE_ARN
    });
    double.reset();
    const renewed = (await seba.post(`/aws/connections/${created.connection.id}/probe`, { service: "s3" })).json().probe;
    expect(renewed).toMatchObject({ ok: true, verified: true });
    expect(double.assumeRoleCalls).toBe(1);

    double.options.expiredCredentials = true;
    clearAwsSessions();
    const expired = (await seba.post(`/aws/connections/${created.connection.id}/probe`, { service: "s3" })).json().probe;
    expect(expired).toMatchObject({ ok: false, status: "error" });
    expect(expired.code).toBe("aws_credentials_expired");
    double.options.expiredCredentials = false;
  });
});
