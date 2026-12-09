import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.ts";
import { templateFor } from "../src/modules/agents/config.ts";
import { validateContent as validateArtifactContent } from "../src/modules/artifacts/content.ts";
import { runtimeOf } from "../src/modules/jobs/runtime.ts";
import { getTool } from "../src/modules/tools/registry.ts";
import { executeTool } from "../src/modules/tools/service.ts";
import { parseDefinition } from "../src/modules/workflows/schema.ts";
import { AIFACTORY_TASK_HINT, FACTORY_AGENTS } from "../src/packs/ai-factory/agents.ts";
import { AIFACTORY_ARTIFACT_TYPES } from "../src/packs/ai-factory/artifacts.ts";
import { DEMO_FILES, MockGitHub } from "../src/packs/ai-factory/connectors/github.ts";
import { LocalProcessSandbox, parseTap } from "../src/packs/ai-factory/sandbox/runner.ts";
import { builtinScan } from "../src/packs/ai-factory/security/sast.ts";
import { resolveMode } from "../src/packs/ai-factory/mode.ts";
import { parseGhLogin } from "../src/packs/ai-factory/tools/github.ts";
import { DEMO_FEATURE_INPUTS, seedAiFactory } from "../src/packs/ai-factory/seed.ts";
import { diskSpaceMonitor, FACTORY_WORKFLOWS } from "../src/packs/ai-factory/workflows.ts";
import { createTestContext, type TestContext } from "./helpers.ts";
import { client, type RuntimeClient } from "./runtime-support.ts";

let t: TestContext;
let app: FastifyInstance;
let sebaCookie: string;
let seba: RuntimeClient;
let tech: string;
let seedRunId: string | null;

const runtime = () => runtimeOf(app.agora);
const drain = () => runtime().queue.drain();
const github = () => new MockGitHub(t.db, t.seed.orgId);

async function restart() {
  await app.close();
  app = await buildApp({ config: t.config, db: t.db });
  await app.ready();
  seba = client(app, sebaCookie);
}

interface StepDto { id: string; status: string; output: any; error: any; input: any }
const getRun = async (runId: string) => (await seba.get(`/rooms/${tech}/runs/${runId}`)).json().run as { status: string; error: any; vars: any; steps: StepDto[] };
const step = (run: { steps: StepDto[] }, id: string) => run.steps.find((s) => s.id === id)!;
const decide = (runId: string, stepId: string, decision: "approve" | "reject", comment?: string) =>
  seba.post(`/rooms/${tech}/runs/${runId}/steps/${stepId}/${decision}`, comment ? { comment } : {});

beforeAll(async () => {
  t = await createTestContext();
  app = t.app;
  sebaCookie = await t.login("seba");
  seba = client(app, sebaCookie);
  tech = t.seed.rooms.tecnologia!;
  const seeded = await seedAiFactory(t.db, t.seed, { runtime: runtime() });
  seedRunId = seeded?.runId ?? null;
}, 60_000);
afterAll(async () => {
  await app.close();
  await t.db.close();
});

describe("plantillas de la fábrica", () => {
  it("los ocho agentes tienen método, definición de terminado, aprobaciones, slots y herramientas existentes", () => {
    expect(FACTORY_AGENTS).toHaveLength(8);
    for (const agent of FACTORY_AGENTS) {
      const template = templateFor({ role: agent.role }, agent.key)!;
      expect(template, agent.key).toBeDefined();
      expect(agent.taskHint).toBe(AIFACTORY_TASK_HINT);
      expect(template.systemPrompt).toMatch(/Definición de terminado/);
      expect(template.systemPrompt).toMatch(/aprobación humana/);
      expect(template.systemPrompt).toMatch(/ADR/);
      expect((template.knowledge ?? []).length).toBeGreaterThanOrEqual(1);
      expect(template.toolIds, agent.key).toEqual(expect.arrayContaining(["local.read_tree", "local.read_file", "github.read_file"]));
      for (const toolId of template.toolIds ?? []) expect(getTool(toolId), `${agent.key} → ${toolId}`).toBeDefined();
    }
  });

  it("los seis flujos validan, usan herramientas registradas y roles de la fábrica", () => {
    const keys = new Set(FACTORY_AGENTS.map((agent) => agent.key));
    expect(FACTORY_WORKFLOWS.map((w) => w.key)).toEqual(["feature_delivery", "bugfix", "security_audit", "incident_response", "automation_build", "disk_space_monitor"]);
    for (const workflow of FACTORY_WORKFLOWS) {
      const parsed = parseDefinition(workflow, { toolExists: (id) => Boolean(getTool(id)) });
      for (const s of parsed.steps) {
        if (s.role) expect(keys.has(s.role), `${workflow.key}.${s.id}`).toBe(true);
        if (s.type === "tool_call" && s.role) {
          expect(templateFor({ role: "" }, s.role)!.toolIds, `${workflow.key}.${s.id}: ${s.role} sin ${s.tool}`).toContain(s.tool);
        }
      }
    }
    expect(diskSpaceMonitor.schedule.cron).toBe("0 */6 * * *");
  });

  it("la lectura local queda presa en la raíz y no abre secretos", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agora-local-"));
    try {
      mkdirSync(join(dir, "src"));
      writeFileSync(join(dir, "src", "app.ts"), "export const ok = 1;\n");
      writeFileSync(join(dir, ".env"), "TOKEN=secreto\n");
      mkdirSync(join(dir, "server", ".data"), { recursive: true });
      writeFileSync(join(dir, "server", ".data", "pglite"), "db");
      const ctx = { config: { localRoot: dir } } as never;
      const tree = await getTool("local.read_tree")!.handler({}, ctx);
      const listed = JSON.stringify((tree.data as { entries: unknown }).entries);
      expect(listed).toContain("src/app.ts");
      expect(listed).not.toContain(".env");
      expect(listed).not.toContain(".data");
      const file = await getTool("local.read_file")!.handler({ path: "src/app.ts" }, ctx);
      expect((file.data as { content: string }).content).toContain("ok");
      await expect(getTool("local.read_file")!.handler({ path: ".env" }, ctx)).rejects.toMatchObject({ code: "forbidden" });
      await expect(getTool("local.read_file")!.handler({ path: "../package.json" }, ctx)).rejects.toBeTruthy();
      await expect(getTool("local.read_file")!.handler({ path: "server/.data/pglite" }, ctx)).rejects.toMatchObject({ code: "forbidden" });
      await expect(getTool("local.check")!.handler({ check: "typecheck" }, ctx)).rejects.toMatchObject({ code: "not_a_checkout" });
      mkdirSync(join(dir, "server", "node_modules", "typescript", "bin"), { recursive: true });
      writeFileSync(join(dir, "server", "package.json"), "{}\n");
      writeFileSync(join(dir, "server", "node_modules", "typescript", "bin", "tsc"), "process.stdout.write(`db=${process.env.DATABASE_URL ?? \"\"}\\n`);\n");
      const check = await getTool("local.check")!.handler({ check: "typecheck" }, ctx);
      expect(check.summary).toBe("server/ typecheck: código 0.");
      mkdirSync(join(dir, "server", "node_modules", "vitest"), { recursive: true });
      writeFileSync(join(dir, "server", "node_modules", "vitest", "vitest.mjs"), "import { appendFileSync } from 'node:fs'; import { dirname, join } from 'node:path'; import { fileURLToPath } from 'node:url'; appendFileSync(join(dirname(fileURLToPath(import.meta.url)),'mark'),'x'); setTimeout(()=>process.exit(0),250);\n");
      const [first, second] = await Promise.all([
        getTool("local.check")!.handler({ check: "test" }, ctx),
        getTool("local.check")!.handler({ check: "test" }, ctx)
      ]);
      expect(first.summary).toContain("código 0");
      expect(second.summary).toContain("ya estaba en marcha");
      expect(readFileSync(join(dir, "server", "node_modules", "vitest", "mark"), "utf8")).toBe("x");
      expect((check.data as { output: string }).output).toContain("db=");
      expect((check.data as { output: string }).output).not.toMatch(/postgres|mysql/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("una verificación colgada se suelta y la siguiente corre", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agora-check-"));
    const previous = process.env.AGORA_CHECK_TIMEOUT_MS;
    process.env.AGORA_CHECK_TIMEOUT_MS = "2000";
    try {
      mkdirSync(join(dir, "server", "node_modules", "vitest"), { recursive: true });
      writeFileSync(join(dir, "server", "package.json"), "{}\n");
      const bin = join(dir, "server", "node_modules", "vitest", "vitest.mjs");
      writeFileSync(bin, "setInterval(() => {}, 1000);\n");
      const ctx = { config: { localRoot: dir } } as never;
      const stuck = await getTool("local.check")!.handler({ check: "test" }, ctx);
      expect(stuck.summary).toContain("quedó libre");
      writeFileSync(bin, "process.exit(0);\n");
      const again = await getTool("local.check")!.handler({ check: "test" }, ctx);
      expect(again.summary).toContain("código 0");
    } finally {
      if (previous === undefined) delete process.env.AGORA_CHECK_TIMEOUT_MS;
      else process.env.AGORA_CHECK_TIMEOUT_MS = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("un token de GitHub no abre el remoto en una sala que no fijó el repo", async () => {
    const secret = async () => "token-de-prueba";
    expect(await resolveMode({ config: {}, secret } as never, "github.token")).toMatchObject({ mode: "mock", secret: null });
    expect(await resolveMode({ config: { allowedRepos: ["estudio/agora"] }, secret } as never, "github.token")).toMatchObject({ mode: "live" });
    expect(await resolveMode({ config: { mode: "mock", allowedRepos: ["estudio/agora"] }, secret } as never, "github.token")).toMatchObject({ mode: "mock", secret: null });
    expect(await resolveMode({ config: {}, secret } as never, "n8n.api_key")).toMatchObject({ mode: "live" });
    await expect(getTool("github.read_tree")!.handler({}, {
      config: { needsConnection: true, allowedRepos: ["estudio/agora"], repo: "estudio/agora" }
    } as never)).rejects.toMatchObject({ code: "github_not_connected" });
    expect(parseGhLogin("First copy your one-time code: ABCD-EFGH\nhttps://github.com/login/device\n")).toEqual({
      code: "ABCD-EFGH", url: "https://github.com/login/device"
    });
  });

  it("cada tipo de pieza valida su contenido y calcula summaryMarkdown", () => {
    for (const type of AIFACTORY_ARTIFACT_TYPES) {
      const content = validateArtifactContent(type, {}) as Record<string, unknown>;
      expect(typeof content.summaryMarkdown, type).toBe("string");
    }
    const spec = validateArtifactContent("spec", { title: "X", acceptanceCriteria: [{ id: "AC1", text: "Anda" }], summaryMarkdown: "trucho" }) as Record<string, string>;
    expect(spec.summaryMarkdown).toContain("AC1");
    expect(spec.summaryMarkdown).not.toBe("trucho");
  });

  it("las herramientas irreversibles son publish con aprobación por defecto", async () => {
    const tools = (await seba.get(`/rooms/${tech}/tools`)).json().tools as Array<{ id: string; risk: string; enabled: boolean; requiresApproval: boolean }>;
    const byId = Object.fromEntries(tools.map((tool) => [tool.id, tool]));
    for (const id of ["github.merge_pr", "deploy.trigger", "n8n.activate_workflow"]) expect(byId[id]).toMatchObject({ risk: "publish", enabled: true, requiresApproval: true });
    expect(byId["ops.server_command"]).toMatchObject({ requiresApproval: true });
    expect(byId["github.read_file"]).toMatchObject({ risk: "read", requiresApproval: false });
  });
});

describe("seed de Tecnología", () => {
  it("suma los agentes a la sala, enriquece el Soul y deja una entrega en curso con spec y code_change", async () => {
    const agents = (await seba.get(`/rooms/${tech}/agents`)).json().agents as Array<{ role: string; config: { templateKey: string } }>;
    for (const agent of FACTORY_AGENTS) {
      expect(agents.find((a) => a.role === agent.role)?.config.templateKey, agent.key).toBe(agent.key);
    }
    const soul = (await seba.get(`/rooms/${tech}/soul`)).json().soul;
    expect(soul.version).toBe(2);
    expect(soul.markdown).toContain("Fábrica de software");
    expect(soul.fields.decisionRules.join(" ")).toMatch(/aprobación/);

    expect(seedRunId).toBeTruthy();
    const run = await getRun(seedRunId!);
    expect(run.status).toBe("waiting");
    expect(step(run, "revision").status).toBe("waiting");
    const list = (await seba.get(`/rooms/${tech}/artifacts`)).json().artifacts as Array<{ type: string }>;
    const types = list.map((a) => a.type);
    for (const type of ["spec", "adr", "code_change", "test_report", "security_report"]) expect(types).toContain(type);
  });
});

describe("feature_delivery de punta a punta (modo mock)", () => {
  const repo = "estudio-norte/e2e";
  const inputs = { ...DEMO_FEATURE_INPUTS, titulo: "Multiplicar (e2e)", repo };

  it("spec → ADR → aprobaciones → PR → pruebas → SAST → revisión → fusión → deploy, con reinicios del motor", async () => {
    const started = await seba.post(`/rooms/${tech}/workflows/feature_delivery/runs`, { inputs }, { "idempotency-key": "e2e-1" });
    expect(started.statusCode).toBe(201);
    const runId = started.json().run.id as string;
    await drain();

    let run = await getRun(runId);
    expect(run.status).toBe("waiting");
    expect(step(run, "aprobar_diseno").status).toBe("waiting");
    expect(step(run, "spec").output.artifactId).toBeTruthy();

    // Reinicio con la aprobación del diseño pendiente.
    await restart();
    expect((await decide(runId, "aprobar_diseno", "approve", "Dale")).statusCode).toBe(200);
    await drain();
    run = await getRun(runId);
    expect(step(run, "qa").output.data).toMatchObject({ ok: true, report: { status: "passed", totals: { failed: 0 } } });
    expect(step(run, "qa").output.data.report.totals.passed).toBeGreaterThanOrEqual(2);
    expect(step(run, "sast").output.data.blocking).toBe(0);
    expect(step(run, "revision").status).toBe("waiting");
    const prNumber = run.vars.pr as number;
    expect((await github().pull(repo, prNumber)).state).toBe("open");

    expect((await decide(runId, "revision", "approve", "LGTM")).statusCode).toBe(200);
    await drain();
    run = await getRun(runId);
    expect(step(run, "fusion").status).toBe("waiting");
    expect((await github().pull(repo, prNumber)).state).toBe("open");

    expect((await decide(runId, "fusion", "approve")).statusCode).toBe(200);
    await drain();
    run = await getRun(runId);
    expect(step(run, "fusion")).toMatchObject({ status: "succeeded", output: { data: { merged: true, mode: "mock" } } });
    expect(step(run, "deploy").status).toBe("waiting");
    expect((await github().file(repo, "src/math.js"))!.content).toContain("multiply");

    // Reinicio con el deploy esperando aprobación.
    await restart();
    expect((await decide(runId, "deploy", "approve")).statusCode).toBe(200);
    await drain();
    run = await getRun(runId);
    expect(run.status).toBe("succeeded");
    expect(step(run, "deploy").output.data).toMatchObject({ status: "succeeded", environment: "produccion" });

    const change = (await seba.get(`/rooms/${tech}/artifacts/${run.vars.cambioId}`)).json().artifact;
    expect(change.currentRevision.content).toMatchObject({ pr: { state: "merged" }, review: { status: "approved" } });
    expect(change.currentRevision.content.summaryMarkdown).toContain("multiply");
    const messages = JSON.stringify((await seba.get(`/rooms/${tech}/messages`)).json());
    expect(messages).toContain("Release notes: Multiplicar (e2e)");
  }, 60_000);

  it("si las pruebas fallan, el flujo se corta antes de la revisión", async () => {
    const broken = [{ path: "test/roto.test.js", content: "import test from \"node:test\";\nimport assert from \"node:assert/strict\";\ntest(\"falla\", () => assert.equal(1, 2));\n" }];
    const started = await seba.post(`/rooms/${tech}/workflows/feature_delivery/runs`, { inputs: { ...inputs, titulo: "Roto", repo: "estudio-norte/roto", cambios: broken } });
    const runId = started.json().run.id as string;
    await drain();
    await decide(runId, "aprobar_diseno", "approve");
    await drain();
    const run = await getRun(runId);
    expect(run.status).toBe("failed");
    expect(step(run, "qa").output.data.report).toMatchObject({ status: "failed", totals: { failed: 1 } });
    expect(step(run, "pruebas_ok").output).toMatchObject({ result: false, next: "fail" });
    for (const id of ["sast", "revision", "fusion", "deploy"]) expect(step(run, id).status, id).toBe("pending");
  }, 60_000);
});

describe("los otros flujos corren en modo mock", () => {
  /** Corre el flujo aprobando cada espera (pasos humanos y aprobaciones de tools) hasta que termina. */
  async function runAll(key: string, inputs: Record<string, unknown>) {
    const res = await seba.post(`/rooms/${tech}/workflows/${key}/runs`, { inputs });
    expect(res.statusCode, res.body).toBe(201);
    const runId = res.json().run.id as string;
    const approved: string[] = [];
    for (let i = 0; i < 12; i += 1) {
      await drain();
      const run = await getRun(runId);
      if (run.status !== "waiting" && run.status !== "running") return { run, approved };
      const waiting = run.steps.find((s) => s.status === "waiting");
      if (!waiting) continue;
      approved.push(waiting.id);
      expect((await decide(runId, waiting.id, "approve")).statusCode).toBe(200);
    }
    throw new Error(`El flujo ${key} no terminó.`);
  }

  it("bugfix: reproduce con una prueba que falla, corrige y despliega", async () => {
    const regression = [{
      path: "test/resta.test.js",
      content: "import test from \"node:test\";\nimport assert from \"node:assert/strict\";\nimport * as math from \"../src/math.js\";\ntest(\"resta\", () => assert.equal(math.sub?.(5, 3), 2));\n"
    }];
    const fix = [{ path: "src/math.js", content: "export function sum(a, b) {\n  return a + b;\n}\n\nexport function sub(a, b) {\n  return a - b;\n}\n" }];
    const { run, approved } = await runAll("bugfix", { titulo: "Falta restar", sintoma: "La calculadora no resta.", repo: "estudio-norte/bugfix", prueba: regression, cambios: fix });
    expect(run.status).toBe("succeeded");
    expect(approved).toEqual(["revision", "fusion", "deploy"]);
    expect(step(run, "repro").output.data.ok).toBe(false);
    expect(step(run, "regresion").output.data.ok).toBe(true);
  }, 60_000);

  it("security_audit, incident_response, automation_build y disk_space_monitor", async () => {
    const audit = await runAll("security_audit", { repo: "estudio-norte/auditoria" });
    expect(audit.run.status).toBe("succeeded");
    expect(audit.approved).toEqual(["triage"]);
    expect(step(audit.run, "deps").output.data).toMatchObject({ source: "mock", blocking: 1 });

    const incident = await runAll("incident_response", { titulo: "Disco lleno en app-1" });
    expect(incident.run.status).toBe("succeeded");
    expect(incident.approved).toEqual(["mitigar", "postmortem_ok"]);

    const flow = await runAll("automation_build", {
      nombre: "Alta de leads",
      nodos: [
        { id: "hook", name: "Webhook", type: "n8n-nodes-base.webhook" },
        { id: "marcar", name: "Marcar", type: "set", parameters: { values: { origen: "web" } } }
      ],
      conexiones: [{ from: "hook", to: "marcar" }],
      payload: { email: "lead@example.com" }
    });
    expect(flow.run.status).toBe("succeeded");
    expect(flow.approved).toEqual(["aprobacion", "activar"]);
    const flowArtifact = (await seba.get(`/rooms/${tech}/artifacts/${flow.run.vars.flujoId}`)).json().artifact;
    expect(flowArtifact.currentRevision.content).toMatchObject({ status: "active", n8n: { active: true }, lastTest: { ok: true, path: ["hook", "marcar"] } });

    const calm = await runAll("disk_space_monitor", { umbral: 99 });
    expect(calm.run.status).toBe("succeeded");
    expect(step(calm.run, "limpiar").status).toBe("skipped");
    const busy = await runAll("disk_space_monitor", { umbral: 10 });
    expect(busy.run.status).toBe("succeeded");
    expect(busy.approved).toEqual(["limpiar"]);
    expect(step(busy.run, "verificar").output.data.maxUsePercent).toBeLessThan(step(busy.run, "medir").output.data.maxUsePercent);
  }, 90_000);
});

describe("fusión y deploy no pasan sin aprobación humana", () => {
  const repo = "estudio-norte/gates";
  let prNumber: number;

  beforeAll(async () => {
    const gh = github();
    await gh.createBranch(repo, "feat/gate");
    await gh.commitFiles(repo, "feat/gate", [{ path: "src/gate.js", content: "export const gate = true;\n" }], "feat: gate", "k1");
    prNumber = (await gh.openPr(repo, { head: "feat/gate", title: "Gate", body: "" })).number;
    for (const [key, tool, args] of [
      ["merge-directo", "github.merge_pr", { repo, number: prNumber }],
      ["deploy-directo", "deploy.trigger", { environment: "produccion" }]
    ] as const) {
      const put = await seba.put(`/rooms/${tech}/workflows/${key}`, {
        name: key, steps: [{ id: "accion", type: "tool_call", name: "Acción", role: "aifactory.devops", tool, args }]
      });
      expect(put.statusCode).toBe(200);
    }
  });

  it("fuera de un trabajo no hay forma de pedir la aprobación", async () => {
    const result = await executeTool(runtime(), {
      toolId: "github.merge_pr", args: { repo, number: prNumber }, actor: t.actor("seba"), roomId: tech
    });
    expect(result).toMatchObject({ ok: false, error: { code: "approval_requires_job" } });
  });

  it("aunque la sala desactive la aprobación, la puerta dura bloquea merge y deploy", async () => {
    for (const tool of ["github.merge_pr", "deploy.trigger"]) {
      expect((await seba.put(`/rooms/${tech}/tools/${tool}`, { requiresApproval: false })).statusCode).toBe(200);
    }
    try {
      for (const key of ["merge-directo", "deploy-directo"]) {
        const runId = (await seba.post(`/rooms/${tech}/workflows/${key}/runs`, { inputs: {} })).json().run.id as string;
        await drain();
        const run = await getRun(runId);
        expect(run.status, key).toBe("failed");
        expect(step(run, "accion").error.code).toBe("approval_required");
      }
      expect((await github().pull(repo, prNumber)).state).toBe("open");
    } finally {
      for (const tool of ["github.merge_pr", "deploy.trigger"]) await seba.put(`/rooms/${tech}/tools/${tool}`, { requiresApproval: true });
    }
  });

  it("si la persona rechaza la fusión, el PR queda abierto y el flujo falla", async () => {
    const runId = (await seba.post(`/rooms/${tech}/workflows/merge-directo/runs`, { inputs: {} })).json().run.id as string;
    await drain();
    expect(step(await getRun(runId), "accion").status).toBe("waiting");
    expect((await decide(runId, "accion", "reject", "Todavía no")).statusCode).toBe(200);
    await drain();
    const run = await getRun(runId);
    expect(run.status).toBe("failed");
    expect(step(run, "accion").status).toBe("rejected");
    expect((await github().pull(repo, prNumber)).state).toBe("open");
  });

  it("un agente no puede aprobarse a sí mismo", async () => {
    const runId = (await seba.post(`/rooms/${tech}/workflows/merge-directo/runs`, { inputs: {} })).json().run.id as string;
    await drain();
    const { decideStep } = await import("../src/modules/workflows/service.ts");
    const agentId = t.seed.agents.devops!;
    await expect(decideStep(runtime(), { orgId: t.seed.orgId, principal: { type: "agent", id: agentId } }, tech, { runId, stepId: "accion", decision: "approved" }))
      .rejects.toMatchObject({ statusCode: 403 });
    expect((await github().pull(repo, prNumber)).state).toBe("open");
  });
});

describe("sandbox de ejecución", () => {
  const sandbox = new LocalProcessSandbox({ rootDir: join(tmpdir(), "agora-sandbox-test") });

  it("corre la suite de node:test y parsea el TAP", async () => {
    const result = await sandbox.run({ files: Object.entries(DEMO_FILES).map(([path, content]) => ({ path, content })), profile: "node-test" });
    expect(result.exitCode).toBe(0);
    expect(parseTap(result.stdout).totals).toMatchObject({ passed: 1, failed: 0 });
  }, 30_000);

  it("corta por tiempo", async () => {
    const result = await sandbox.run({ files: [{ path: "loop.js", content: "for (;;) {}\n" }], profile: "node", entry: "loop.js", timeoutMs: 700 });
    expect(result.timedOut).toBe(true);
    expect(result.exitCode).toBeNull();
    expect(result.durationMs).toBeLessThan(10_000);
  }, 30_000);

  it("no puede leer ni escribir fuera de su directorio, ni lanzar procesos, ni usar la red, ni ver el entorno", async () => {
    const secretFile = join(tmpdir(), `agora-secreto-${randomUUID()}.txt`);
    writeFileSync(secretFile, "contenido-secreto-del-host");
    process.env.AGORA_TEST_SECRET = "no-deberia-verse";
    try {
      const script = [
        "const fs = require('fs');",
        "const out = {};",
        "try { out.read = fs.readFileSync(process.argv[2], 'utf8'); } catch (e) { out.read = e.code; }",
        "try { fs.readFileSync('../../package.json', 'utf8'); out.parent = 'ok'; } catch (e) { out.parent = e.code; }",
        "try { fs.writeFileSync(require('path').join(process.argv[3], 'pwned.txt'), 'x'); out.write = 'ok'; } catch (e) { out.write = e.code; }",
        "try { require('child_process').execSync('echo hola'); out.spawn = 'ok'; } catch (e) { out.spawn = e.code; }",
        "try { require('net').connect(80, 'example.com'); out.net = 'ok'; } catch (e) { out.net = e.code; }",
        "out.env = process.env.AGORA_TEST_SECRET ?? null;",
        "Promise.resolve().then(() => fetch('http://example.com')).then(() => { out.fetch = 'ok'; }, (e) => { out.fetch = e.code; })",
        "  .finally(() => console.log(JSON.stringify(out)));"
      ].join("\n");
      const result = await sandbox.run({
        files: [{ path: "package.json", content: "{\"type\":\"commonjs\"}" }, { path: "escape.js", content: script }],
        profile: "node", entry: "escape.js", args: [secretFile, tmpdir()]
      });
      const out = JSON.parse(result.stdout.trim().split("\n").at(-1)!);
      expect(out.read).toBe("ERR_ACCESS_DENIED");
      expect(out.parent).toBe("ERR_ACCESS_DENIED");
      expect(out.write).toBe("ERR_ACCESS_DENIED");
      expect(out.spawn).toBe("ERR_ACCESS_DENIED");
      expect(out.net).toBe("ERR_SANDBOX_NETWORK");
      expect(out.fetch).toBe("ERR_SANDBOX_NETWORK");
      expect(out.env).toBeNull();
      expect(result.stdout).not.toContain("contenido-secreto-del-host");
    } finally {
      rmSync(secretFile, { force: true });
      rmSync(join(tmpdir(), "pwned.txt"), { force: true });
      delete process.env.AGORA_TEST_SECRET;
    }
  }, 30_000);

  it("rechaza rutas que escapan, perfiles fuera de la lista, opciones de Node y red", async () => {
    for (const path of ["../fuera.js", "/etc/passwd", "C:\\Windows\\x.js", "a/../../b.js", "NUL.js", ".sandbox/x.js"]) {
      await expect(sandbox.run({ files: [{ path, content: "" }], profile: "lint" }), path).rejects.toMatchObject({ code: "sandbox_bad_path" });
    }
    await expect(sandbox.run({ files: [{ path: "a.js", content: "" }], profile: "bash" as never })).rejects.toBeTruthy();
    await expect(sandbox.run({ files: [{ path: "a.js", content: "" }], profile: "node", entry: "a.js", args: ["--allow-fs-read=*"] }))
      .rejects.toMatchObject({ code: "sandbox_bad_args" });
    await expect(sandbox.run({ files: [{ path: "a.js", content: "" }], profile: "node", entry: "otro.js" })).rejects.toMatchObject({ code: "sandbox_bad_entry" });
    await expect(sandbox.run({ files: [{ path: "a.js", content: "" }], profile: "node", entry: "a.js", network: true })).rejects.toMatchObject({ code: "sandbox_network_denied" });
  });

  it("la herramienta rechaza perfiles fuera de la lista", async () => {
    const result = await executeTool(runtime(), {
      toolId: "sandbox.run", args: { files: [{ path: "a.js", content: "1" }], profile: "sh" }, actor: t.actor("seba"), roomId: tech
    });
    expect(result).toMatchObject({ ok: false, error: { code: "invalid_args" } });
  });
});

describe("SAST", () => {
  const token = `ghp_${"A1b2C3d4E5".repeat(4)}`;

  it("encuentra un secreto plantado y lo enmascara", () => {
    const findings = builtinScan([
      { path: "src/config.js", content: `export const config = {\n  region: "eu",\n  githubToken: "${token}"\n};\n` },
      { path: "src/ok.js", content: "export const ok = 1;\n" }
    ]);
    const secret = findings.find((f) => f.ruleId === "secret.github_token")!;
    expect(secret).toMatchObject({ severity: "critical", cwe: "CWE-798", file: "src/config.js", line: 3 });
    expect(JSON.stringify(findings)).not.toContain(token);
  });

  it("la herramienta marca el hallazgo como bloqueante", async () => {
    const result = await executeTool(runtime(), {
      toolId: "sast.scan", args: { files: [{ path: "src/db.js", content: `const key = "${token}";\ndb.query("SELECT * FROM t WHERE id = " + id);\n` }] },
      actor: t.actor("seba"), roomId: tech
    });
    expect(result.ok).toBe(true);
    const data = (result as { data: any }).data;
    expect(data.blocking).toBeGreaterThanOrEqual(2);
    expect(data.report.findings.map((f: { ruleId: string }) => f.ruleId)).toEqual(expect.arrayContaining(["secret.github_token", "injection.sql"]));
    expect(JSON.stringify(result)).not.toContain(token);
  });
});

describe("contrato del GitHub simulado", () => {
  const repo = "estudio-norte/contrato";

  it("repo inicial, ramas idempotentes, commits idempotentes por clave y diffs", async () => {
    const gh = github();
    const tree = await gh.tree(repo);
    expect(tree.entries.filter((e) => e.type === "blob").map((e) => e.path).sort()).toEqual(Object.keys(DEMO_FILES).sort());
    expect(await gh.createBranch(repo, "feat/x")).toMatchObject({ created: true, from: "main" });
    expect(await gh.createBranch(repo, "feat/x")).toMatchObject({ created: false });
    const files = [{ path: "src/math.js", content: "export function sum(a, b) {\n  return a + b; // @ci-fail\n}\n" }];
    const first = await gh.commitFiles(repo, "feat/x", files, "rompe el CI", "key-1");
    const again = await gh.commitFiles(repo, "feat/x", files, "rompe el CI", "key-1");
    expect(again.sha).toBe(first.sha);
    expect(first.files[0]).toMatchObject({ path: "src/math.js", status: "modified", additions: 1, deletions: 1 });
    expect(first.files[0]!.diff).toContain("+  return a + b; // @ci-fail");
  });

  it("PR, checks, comentario y merge sólo con CI en verde", async () => {
    const gh = github();
    const pr = await gh.openPr(repo, { head: "feat/x", title: "X", body: "" });
    expect(pr).toMatchObject({ number: 1, state: "open", created: true });
    expect((await gh.openPr(repo, { head: "feat/x", title: "X", body: "" })).created).toBe(false);
    expect((await gh.checks(repo, "feat/x")).status).toBe("failure");
    await expect(gh.merge(repo, 1, "squash")).rejects.toMatchObject({ code: "checks_failing" });
    await gh.commitFiles(repo, "feat/x", [{ path: "src/math.js", content: "export function sum(a, b) {\n  return b + a;\n}\n" }], "arregla", "key-2");
    expect((await gh.checks(repo, "feat/x")).status).toBe("success");
    expect((await gh.comment(repo, 1, "Pruebas OK", "c-1")).url).toContain("/pull/1#issuecomment-");
    const merged = await gh.merge(repo, 1, "squash");
    expect(merged).toMatchObject({ merged: true, pr: { state: "merged" } });
    expect((await gh.file(repo, "src/math.js"))!.content).toContain("b + a");
    expect((await gh.merge(repo, 1, "squash")).sha).toBe(merged.sha);
  });

  it("las herramientas no escriben en ramas protegidas ni en repos fuera de la lista de la sala", async () => {
    const protectedWrite = await executeTool(runtime(), {
      toolId: "github.commit_files", args: { repo, branch: "main", message: "directo", files: [{ path: "a.txt", content: "x" }] },
      actor: t.actor("seba"), roomId: tech
    });
    expect(protectedWrite).toMatchObject({ ok: false, error: { code: "forbidden" } });

    await seba.put(`/rooms/${tech}/tools/github.read_file`, { config: { allowedRepos: ["estudio-norte/otro"] } });
    try {
      const denied = await executeTool(runtime(), { toolId: "github.read_file", args: { repo, path: "README.md" }, actor: t.actor("seba"), roomId: tech });
      expect(denied).toMatchObject({ ok: false, error: { code: "forbidden" } });
    } finally {
      await seba.put(`/rooms/${tech}/tools/github.read_file`, { config: {} });
    }
    const read = await executeTool(runtime(), { toolId: "github.read_file", args: { repo, path: "README.md" }, actor: t.actor("seba"), roomId: tech });
    expect(read).toMatchObject({ ok: true, data: { mode: "mock", path: "README.md" } });
  });
});
