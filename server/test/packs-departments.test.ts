import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { configLayerSchema, getAgentTemplate } from "../src/modules/agents/config.ts";
import { triggerOf } from "../src/modules/agents/module.ts";
import { registerModelProvider } from "../src/modules/agents/models/index.ts";
import { requestedUpdate } from "../src/modules/agents/models/rules.ts";
import type { ModelRequest } from "../src/modules/agents/models/types.ts";
import { runtimeOf, type Runtime } from "../src/modules/jobs/runtime.ts";
import { validateContent } from "../src/modules/artifacts/content.ts";
import { defaultRequiresApproval, getTool } from "../src/modules/tools/registry.ts";
import { getWorkflowTemplate } from "../src/modules/workflows/registry.ts";
import { flattenSteps, parseDefinition } from "../src/modules/workflows/schema.ts";
import { listDepartments } from "../src/packs/_shared/catalog.ts";
import { departmentSeed } from "../src/packs/_shared/department.ts";
import { createTestContext, type TestContext } from "./helpers.ts";
import { client, type RuntimeClient } from "./runtime-support.ts";

const PACKS = ["direccion", "legal", "operaciones-finanzas", "producto", "soporte", "talento", "ventas"];

let t: TestContext;
let rt: Runtime;
let seba: RuntimeClient;
let julia: RuntimeClient;
const room = (slug: string) => t.seed.rooms[slug]!;

interface StepView { id: string; type: string; status: string; input: any; output: any; error: any }
interface RunView { id: string; status: string; inputs: Record<string, unknown>; vars: Record<string, unknown>; steps: StepView[] }

const drain = () => rt.queue.drain({ ignoreDelay: true });
const getRun = async (roomId: string, runId: string): Promise<RunView> => (await seba.get(`/rooms/${roomId}/runs/${runId}`)).json().run;
const stepOf = (run: RunView, id: string) => run.steps.find((s) => s.id === id)!;

async function start(roomId: string, key: string, inputs: Record<string, unknown>, as: RuntimeClient = seba) {
  const res = await as.post(`/rooms/${roomId}/workflows/${key}/runs`, { inputs });
  if (res.statusCode !== 201) throw new Error(`No arrancó ${key}: ${res.body}`);
  return res.json().run.id as string;
}

/** Procesa la cola y decide cada paso en espera (aprobaciones humanas y de tools) con quien se indique. */
async function runToEnd(roomId: string, runId: string, options: { as?: Record<string, RuntimeClient>; reject?: string[] } = {}) {
  const decisions: string[] = [];
  let run = await getRun(roomId, runId);
  for (let round = 0; round < 30; round += 1) {
    await drain();
    run = await getRun(roomId, runId);
    if (!["running", "waiting"].includes(run.status)) break;
    for (const s of run.steps.filter((item) => item.status === "waiting")) {
      const decision = options.reject?.includes(s.id) ? "reject" : "approve";
      const res = await (options.as?.[s.id] ?? seba).post(`/rooms/${roomId}/runs/${runId}/steps/${s.id}/${decision}`, { comment: "Revisado" });
      if (res.statusCode !== 200) throw new Error(`No pude decidir ${s.id}: ${res.body}`);
      decisions.push(`${s.id}:${decision}`);
    }
  }
  return { run, decisions };
}

const artifactsOf = async (roomId: string, type: string) =>
  ((await seba.get(`/rooms/${roomId}/artifacts`)).json().artifacts as Array<{ id: string; type: string; title: string; currentRevision: { content: any } }>)
    .filter((artifact) => artifact.type === type);

const lastMessages = async (roomId: string, n = 3) =>
  ((await seba.get(`/rooms/${roomId}/messages?limit=200`)).json().messages as Array<{ text: string }>).slice(-n).map((m) => m.text);

beforeAll(async () => {
  t = await createTestContext();
  rt = runtimeOf(t.app.agora);
  for (const pack of PACKS) await departmentSeed(pack)!(t.db, t.seed);
  await triggerOf(rt).pollOnce(); // lo sembrado no dispara respuestas
  seba = client(t.app, await t.login("seba"));
  julia = client(t.app, await t.login("julia"));
});
afterAll(() => t.close());

describe("registro de los packs de departamento", () => {
  it("registra los siete departamentos con sus agentes, piezas, flujos y tools", () => {
    expect(listDepartments().map((d) => d.pack)).toEqual(expect.arrayContaining(PACKS));
    for (const pack of PACKS) {
      const department = listDepartments().find((d) => d.pack === pack)!;
      expect(department.agents.length, pack).toBeGreaterThanOrEqual(2);
      expect(department.artifactTypes.length, pack).toBeGreaterThanOrEqual(3);
      expect(department.workflows.length, pack).toBeGreaterThanOrEqual(2);
      expect(department.workflows).toContain(department.mainWorkflow);
      for (const tool of department.tools) expect(getTool(tool), `${pack} → ${tool}`).toBeTruthy();
      // Sin summaryMarkdown ni estructura, el contenido se rechaza: el tipo tiene esquema propio.
      for (const type of department.artifactTypes) expect(() => validateContent(type, {}), `${pack} → ${type}`).toThrow();
    }
  });

  it("cada plantilla valida: prompt profesional, metodología, conocimiento, tools existentes y ruteo", () => {
    for (const department of listDepartments().filter((d) => PACKS.includes(d.pack))) {
      for (const agent of department.agents) {
        const template = getAgentTemplate(agent.templateKey)!;
        expect(template, agent.templateKey).toBeTruthy();
        const { systemPrompt, temperature, toolIds, knowledge, memory, methodology, routing } = template;
        expect(() => configLayerSchema.parse({ systemPrompt, temperature, toolIds, knowledge, memory, methodology, routing }), agent.templateKey).not.toThrow();
        expect(systemPrompt).toMatch(/## Aprobaciones/);
        expect(systemPrompt).toMatch(/voseo/);
        expect(methodology!.steps.length).toBeGreaterThanOrEqual(3);
        expect(methodology!.name.length).toBeGreaterThan(5);
        expect(template.knowledge?.length, agent.templateKey).toBeGreaterThan(0);
        expect(template.routing!.keywords!.length).toBeGreaterThan(3);
        expect(template.description).toBeTruthy();
        for (const tool of toolIds ?? []) expect(getTool(tool), `${agent.templateKey} → ${tool}`).toBeTruthy();
      }
    }
  });

  it("los flujos validan, usan roles de plantillas existentes, tienen aprobación humana y las tools externas piden aprobación", () => {
    for (const department of listDepartments().filter((d) => PACKS.includes(d.pack))) {
      for (const key of department.workflows) {
        const workflow = getWorkflowTemplate(key)!;
        expect(() => parseDefinition(workflow, { toolExists: (id) => Boolean(getTool(id)) }), key).not.toThrow();
        const steps = flattenSteps(workflow.steps).map(({ step }) => step);
        expect(steps.filter((s) => s.type === "human_approval").length, key).toBeGreaterThan(0);
        for (const s of steps) {
          if ((s.type === "agent_task" || s.type === "tool_call") && s.role) expect(getAgentTemplate(s.role), `${key}.${s.id}`).toBeTruthy();
          if (s.type === "tool_call") {
            const tool = getTool(s.tool)!;
            if (tool.risk === "publish" || tool.risk === "external") expect(defaultRequiresApproval(tool), s.tool).toBe(true);
          }
          // Con el proveedor determinista, una instrucción de flujo nunca se interpreta como un pedido de edición.
          if (s.type === "agent_task") {
            expect(requestedUpdate({ type: "document", content: { headline: "x", subtitle: "y", points: [] } }, s.instruction), `${key}.${s.id}`).toBeNull();
          }
        }
      }
    }
  });
});

describe("seed de departamentos", () => {
  it("crea o enriquece las salas con agentes, Soul, pieza de ejemplo y rutinas heredadas, y es idempotente", async () => {
    for (const pack of PACKS) await departmentSeed(pack)!(t.db, t.seed);
    const rooms = (await seba.get("/rooms")).json().rooms as Array<{ id: string; slug: string; name: string }>;
    const bySlug = new Map(rooms.map((r) => [r.slug, r]));
    for (const slug of ["direccion", "ventas", "finanzas", "legal", "soporte", "producto", "talento"]) expect(bySlug.get(slug), slug).toBeTruthy();
    expect(bySlug.get("finanzas")!.name).toBe("Operaciones & Finanzas");
    expect(rooms.filter((r) => r.slug === "producto")).toHaveLength(1);

    for (const department of listDepartments().filter((d) => PACKS.includes(d.pack))) {
      const roomId = room(department.roomSlug);
      const members = (await seba.get(`/rooms/${roomId}/members`)).json().members as Array<{ principal: { type: string; slug?: string } }>;
      for (const agent of department.agents) {
        expect(members.some((m) => m.principal.type === "agent" && m.principal.slug === agent.slug), `${department.pack} → ${agent.slug}`).toBe(true);
      }
      const soul = (await seba.get(`/rooms/${roomId}/soul`)).json().soul;
      expect(soul.source, department.pack).toBe("room");
      expect((await seba.get(`/rooms/${roomId}/artifacts`)).json().artifacts.length).toBeGreaterThan(0);
    }
    const agents = await t.db.query<{ n: string }>("SELECT count(*) AS n FROM agent WHERE org_id = $1 AND slug IN ('olga', 'marcos', 'elena', 'paula', 'hugo', 'mara', 'rita')", [t.seed.orgId]);
    expect(Number(agents[0]!.n)).toBe(7);

    expect((await seba.get(`/rooms/${room("legal")}/data-policy`)).json().policy).toMatchObject({ dataResidency: "strict" });
    expect((await seba.get(`/rooms/${room("talento")}/data-policy`)).json().policy).toMatchObject({ dataResidency: "strict" });
    expect((await seba.get(`/rooms/${room("ventas")}/data-policy`)).json().policy).toMatchObject({ dataResidency: "standard" });

    const schedules = await t.db.query<{ seed_key: string; cron: string; room_id: string }>("SELECT seed_key, cron, room_id FROM schedule WHERE org_id = $1", [t.seed.orgId]);
    expect(schedules).toEqual(expect.arrayContaining([
      expect.objectContaining({ seed_key: "legacy:resumen-diario", cron: "30 7 * * 1-5", room_id: room("direccion") }),
      expect.objectContaining({ seed_key: "legacy:calidad-leads", room_id: room("ventas") })
    ]));
  });
});

describe("flujo principal de cada departamento (modo simulado, con aprobaciones)", () => {
  it("Dirección: el resumen matutino se publica en la sala", async () => {
    const runId = await start(room("direccion"), "daily_briefing", {});
    const { run } = await runToEnd(room("direccion"), runId);
    expect(run.status).toBe("succeeded");
    expect(stepOf(run, "relevar").output.data.rooms.length).toBeGreaterThan(3);
    expect((await lastMessages(room("direccion"), 1))[0]).toMatch(/Resumen/);
  });

  it("Ventas: un lead BANT calificado pasa a oportunidad con aprobación humana y aprobación de la escritura en el CRM", async () => {
    const runId = await start(room("ventas"), "lead_qualification", { leadId: "L-1001" });
    const { run, decisions } = await runToEnd(room("ventas"), runId);
    expect(run.status).toBe("succeeded");
    expect(decisions).toEqual(["aprobacion:approve", "actualizar_crm:approve"]);
    expect(run.vars).toMatchObject({ puntaje: 100, veredicto: "calificado" });
    expect(stepOf(run, "actualizar_crm").output.data).toMatchObject({ leadId: "L-1001", updated: { stage: "opportunity" }, mock: true });
    expect(stepOf(run, "nutrir").status).toBe("skipped");
    const plan = (await artifactsOf(room("ventas"), "account_plan")).find((a) => a.title === "Nordika Retail SL")!;
    expect(plan.currentRevision.content.qualification).toMatchObject({ framework: "BANT", verdict: "calificado" });

    const weak = await start(room("ventas"), "lead_qualification", { leadId: "L-1002" });
    const second = await runToEnd(room("ventas"), weak);
    expect(second.run.status).toBe("succeeded");
    expect(second.decisions).toEqual([]);
    expect(second.run.vars.veredicto).toBe("descartar");
    expect((await lastMessages(room("ventas"), 1))[0]).toMatch(/L-1002 queda en descartar/);
  });

  it("Operaciones & Finanzas: el cierre mensual explica desvíos, proyecta caja y cierra con aprobación del owner", async () => {
    const runId = await start(room("finanzas"), "monthly_close", { period: "2026-10" });
    const { run, decisions } = await runToEnd(room("finanzas"), runId);
    expect(run.status).toBe("succeeded");
    expect(decisions).toEqual(["aprobacion:approve"]);
    expect(Number(run.vars.desvios)).toBeGreaterThan(0);
    const [budget] = await artifactsOf(room("finanzas"), "budget");
    expect(budget!.currentRevision.content).toMatchObject({ period: "2026-10", status: "closed" });
    expect((await artifactsOf(room("finanzas"), "cashflow_forecast"))[0]!.currentRevision.content.weeks).toHaveLength(13);
  });

  it("Legal: intake → cláusulas → riesgo → redlines con cita a la página → aprobación del abogado", async () => {
    const text = [
      "CONTRATO DE PRESTACIÓN DE SERVICIOS",
      "PRIMERA. Objeto", "El proveedor presta servicios de diseño.",
      "SEGUNDA. Precio y pago", "Las facturas se pagan a 90 días desde su recepción.",
      "TERCERA. Responsabilidad", "El proveedor responderá de forma ilimitada por cualquier daño derivado del servicio.",
      "[[página 2]]",
      "CUARTA. Propiedad intelectual", "El proveedor cede en exclusiva todos los derechos de explotación.",
      "QUINTA. Duración", "Vigencia de un año, con renovación automática por periodos iguales.",
      "SEXTA. Ley aplicable y jurisdicción", "Las partes se someten a los tribunales de Nueva York."
    ].join("\n");
    const runId = await start(room("legal"), "contract_review", { text, fileName: "Contrato Nordika.pdf", fileId: "drive-123", counterparty: "Nordika Retail SL" });
    const { run, decisions } = await runToEnd(room("legal"), runId);
    expect(run.status).toBe("succeeded");
    expect(decisions).toEqual(["aprobacion:approve"]);
    expect(stepOf(run, "cambios").status).toBe("skipped");
    const review = (await artifactsOf(room("legal"), "legal_review")).find((a) => a.title.includes("Contrato Nordika"))!;
    const content = review.currentRevision.content;
    expect(content).toMatchObject({ status: "approved", overallRisk: "alto", recommendation: "negociar" });
    const ip = content.clauses.find((c: any) => c.kind === "propiedad_intelectual");
    expect(ip).toMatchObject({ page: 2, risk: "alto", citation: { fileId: "drive-123", page: 2 } });
    expect(ip.redline.proposed).toMatch(/licencia no exclusiva/);
    expect(content.clauses.filter((c: any) => c.redline).length).toBeGreaterThanOrEqual(4);
    expect(content.missingClauses.map((m: any) => m.kind)).toEqual(expect.arrayContaining(["confidencialidad", "terminacion"]));
    expect(content.summaryMarkdown).toMatch(/pág\. 2/);
  });

  it("Soporte: triage ITIL con SLA y escalado de P1 aprobado", async () => {
    const runId = await start(room("soporte"), "ticket_triage", { asOf: "2026-11-27T12:00:00Z" });
    const { run, decisions } = await runToEnd(room("soporte"), runId);
    expect(run.status).toBe("succeeded");
    expect(decisions).toEqual(["aprobacion:approve", "escalar:approve"]);
    expect(stepOf(run, "escalar").output.data).toMatchObject({ escalated: ["T-202"], team: "guardia" });
    const [digest] = await artifactsOf(room("soporte"), "ticket_digest");
    const tickets = digest!.currentRevision.content.tickets as Array<{ id: string; priority: string; team: string }>;
    expect(tickets[0]).toMatchObject({ id: "T-202", priority: "P1", team: "Soporte IT" });
    expect(tickets.find((x) => x.id === "T-203")).toMatchObject({ team: "Atención al Cliente/Alumno" });
  });

  it("Producto: sprint de discovery → roadmap RICE aprobado; el PRD aprobado se traspasa a AI Factory", async () => {
    const runId = await start(room("producto"), "discovery_sprint", { question: "¿Por qué se traban las aprobaciones?" });
    const { run } = await runToEnd(room("producto"), runId);
    expect(run.status).toBe("succeeded");
    const [roadmap] = await artifactsOf(room("producto"), "roadmap");
    expect(roadmap!.currentRevision.content.items[0]).toMatchObject({ title: "Aprobaciones con rastro por versión", bucket: "ahora" });

    const tecnologia = room("tecnologia");
    const prdRun = await start(room("producto"), "prd_to_delivery", {
      title: "Historial de aprobaciones", problem: "No se sabe quién aprobó qué versión.",
      requirements: "Registrar aprobador y versión\nMostrar historial", criteria: "Al aprobar queda registrado quién y qué versión", targetRoomId: tecnologia
    });
    const delivered = await runToEnd(room("producto"), prdRun, { reject: [] });
    expect(delivered.run.status).toBe("succeeded");
    const handoff = stepOf(delivered.run, "traspaso").output.data;
    if (getWorkflowTemplate("feature_delivery")) {
      expect(handoff).toMatchObject({ handedOff: true, workflow: "feature_delivery", roomId: tecnologia });
      const [row] = await t.db.query<{ workflow_key: string; inputs: any }>("SELECT workflow_key, inputs FROM workflow_run WHERE id = $1", [handoff.runId]);
      expect(row).toMatchObject({ workflow_key: "feature_delivery", inputs: expect.objectContaining({ titulo: "Historial de aprobaciones" }) });
    } else {
      expect(handoff.handedOff).toBe(false);
    }
  });

  it("Talento: evaluación ciega con controles de sesgo y decisión humana (sólo el owner)", async () => {
    const runId = await start(room("talento"), "hiring_pipeline", { role: "Diseñador/a de producto" });
    await drain();
    let run = await getRun(room("talento"), runId);
    expect(stepOf(run, "decision").status).toBe("waiting");
    const denied = await julia.post(`/rooms/${room("talento")}/runs/${runId}/steps/decision/approve`, {});
    expect(denied.statusCode).toBe(403);
    ({ run } = await runToEnd(room("talento"), runId));
    expect(run.status).toBe("succeeded");
    const [card] = await artifactsOf(room("talento"), "candidate_scorecard");
    const content = card!.currentRevision.content;
    expect(content).toMatchObject({ blind: true, status: "decided", decision: { candidateCode: "C-01", outcome: "oferta", decidedBy: "Seba" } });
    expect(content.biasChecks.find((c: any) => c.check.startsWith("Atributos protegidos")).detail).toMatch(/age, gender, nationality/);
    expect(content.biasChecks.find((c: any) => c.check.startsWith("Notas")).passed).toBe(false);
    expect(content.summaryMarkdown).not.toMatch(/Lucía|Martín|Aisha|Pedro/);
  });
});

describe("aprobación de compras por umbral", () => {
  const purchase = (amount: number) => start(room("finanzas"), "purchase_approval", { item: `Compra de ${amount}`, vendor: "Proveedor SL", amount });
  const approvals = (run: RunView) => run.steps.filter((s) => s.type === "human_approval" && s.status === "succeeded").map((s) => s.id);

  it("bajo el límite automático no pide aprobaciones", async () => {
    const { run, decisions } = await runToEnd(room("finanzas"), await purchase(150));
    expect(run.status).toBe("succeeded");
    expect(decisions).toEqual([]);
    expect(run.vars.nivel).toBe("auto");
  });

  it("hasta el límite del responsable: una aprobación (editor u owner)", async () => {
    const { run, decisions } = await runToEnd(room("finanzas"), await purchase(1500), { as: { aprobacion_responsable: julia } });
    expect(run.status).toBe("succeeded");
    expect(decisions).toEqual(["aprobacion_responsable:approve"]);
    expect(stepOf(run, "aprobacion_finanzas").status).toBe("skipped");
  });

  it("sobre el límite del responsable: responsable + Finanzas, por personas distintas", async () => {
    const { run, decisions } = await runToEnd(room("finanzas"), await purchase(5000), { as: { aprobacion_responsable: julia } });
    expect(run.status).toBe("succeeded");
    expect(decisions).toEqual(["aprobacion_responsable:approve", "aprobacion_finanzas:approve"]);
    expect(approvals(run)).toEqual(["aprobacion_responsable", "aprobacion_finanzas"]);
    expect(stepOf(run, "aprobacion_direccion").status).toBe("skipped");
    const request = (await artifactsOf(room("finanzas"), "purchase_request")).find((a) => a.title === "Compra: Compra de 5000")!;
    expect(request.currentRevision.content).toMatchObject({ status: "approved", tier: "finanzas", approvals: [{ decidedBy: "Julia" }, { decidedBy: "Seba" }] });
  });

  it("sobre el límite de Finanzas: también Dirección", async () => {
    const { run, decisions } = await runToEnd(room("finanzas"), await purchase(25000), { as: { aprobacion_responsable: julia } });
    expect(run.status).toBe("succeeded");
    expect(decisions).toEqual(["aprobacion_responsable:approve", "aprobacion_finanzas:approve", "aprobacion_direccion:approve"]);
    expect(run.vars.nivel).toBe("direccion");
  });

  it("Finanzas sólo la aprueba el owner y una misma persona no cubre los dos niveles", async () => {
    const runId = await purchase(5000);
    await drain();
    expect((await seba.post(`/rooms/${room("finanzas")}/runs/${runId}/steps/aprobacion_responsable/approve`, {})).statusCode).toBe(200);
    await drain();
    expect((await julia.post(`/rooms/${room("finanzas")}/runs/${runId}/steps/aprobacion_finanzas/approve`, {})).statusCode).toBe(403);
    const { run } = await runToEnd(room("finanzas"), runId);
    expect(run.status).toBe("failed");
    expect(JSON.stringify(stepOf(run, "cuatro_ojos").error)).toMatch(/segregation_required|personas distintas/);
  });

  it("los umbrales se ajustan por sala con los parámetros del flujo", async () => {
    const put = await seba.put(`/rooms/${room("finanzas")}/workflows/purchase_approval/parameters`, { values: { managerLimit: 6000 } });
    expect(put.statusCode).toBe(200);
    expect(put.json().parameters.find((p: any) => p.name === "managerLimit")).toMatchObject({ value: 6000, default: 2000, customized: true });
    const { run, decisions } = await runToEnd(room("finanzas"), await purchase(5000), { as: { aprobacion_responsable: julia } });
    expect(run.status).toBe("succeeded");
    expect(decisions).toEqual(["aprobacion_responsable:approve"]);
    expect((await seba.put(`/rooms/${room("finanzas")}/workflows/purchase_approval/parameters`, { values: { managerLimit: -1 } })).statusCode).toBe(400);
    expect((await seba.put(`/rooms/${room("finanzas")}/workflows/purchase_approval/parameters`, { values: { inventado: 1 } })).statusCode).toBe(400);
  });
});

describe("parámetros de flujo por sala", () => {
  it("Ventas cambia el marco de calificación a MEDDIC y las ejecuciones nuevas lo usan", async () => {
    const before = (await seba.get(`/rooms/${room("ventas")}/workflows/lead_qualification/parameters`)).json();
    expect(before.parameters.find((p: any) => p.name === "framework")).toMatchObject({ value: "BANT", options: ["BANT", "MEDDIC"] });
    expect((await seba.put(`/rooms/${room("ventas")}/workflows/lead_qualification/parameters`, { values: { framework: "SPIN" } })).statusCode).toBe(400);
    expect((await seba.put(`/rooms/${room("ventas")}/workflows/lead_qualification/parameters`, { values: { framework: "MEDDIC" } })).statusCode).toBe(200);
    const runId = await start(room("ventas"), "lead_qualification", { leadId: "L-1008" });
    const { run } = await runToEnd(room("ventas"), runId);
    expect(run.inputs.framework).toBe("MEDDIC");
    expect(stepOf(run, "calificar").output.data.criteria.map((c: any) => c.key)).toContain("economic_buyer");
    const daily = (await seba.get(`/rooms/${room("ventas")}/workflows/lead_quality_daily/parameters`)).json();
    expect(daily.schedule).toMatchObject({ cron: "0 8 * * 1-5", legacy: "Calidad País Leads Odoo diaria" });
  });
});

describe("PII en salas con residencia estricta", () => {
  it("Legal nunca manda datos personales sin seudonimizar a un modelo externo, aunque la seudonimización global esté apagada", async () => {
    const requests: Array<{ room: string; body: string }> = [];
    let current = "";
    registerModelProvider({
      id: "fake-dept",
      external: true,
      available: () => true,
      defaultModel: () => "eco",
      async generate(request: ModelRequest) {
        requests.push({ room: current, body: JSON.stringify(request) });
        return { text: "Revisado.", toolCalls: [], provider: "fake-dept", model: request.model };
      }
    });
    const previous = rt.env.pseudonymize;
    (rt.env as { pseudonymize: boolean }).pseudonymize = false;
    try {
      for (const slug of ["paula", "marcos"]) {
        const roomId = slug === "paula" ? room("legal") : room("ventas");
        const res = await seba.put(`/rooms/${roomId}/agents/${t.seed.agents[slug]}/config`, { model: "fake-dept:eco" });
        expect(res.statusCode, res.body).toBe(200);
      }
      const text = [
        "PRIMERA. Objeto", "Servicios de diseño para Nordika.",
        "SEGUNDA. Notificaciones", "Las notificaciones se dirigen a Marta Ibáñez (marta.ibanez@nordika.es, DNI 12345678Z)."
      ].join("\n");
      current = "legal";
      const legalRun = await start(room("legal"), "contract_review", {
        text, fileName: "Anexo Nordika.pdf", parties: [{ name: "Marta Ibáñez", role: "Representante" }]
      });
      await runToEnd(room("legal"), legalRun, { reject: ["aprobacion"] });
      current = "ventas";
      await runToEnd(room("ventas"), await start(room("ventas"), "lead_qualification", { leadId: "L-1005", framework: "BANT" }), { reject: ["aprobacion"] });
    } finally {
      (rt.env as { pseudonymize: boolean }).pseudonymize = previous;
    }

    const legal = requests.filter((r) => r.room === "legal");
    expect(legal.length).toBeGreaterThan(0);
    for (const { body } of legal) {
      expect(body).not.toContain("Marta Ibáñez");
      expect(body).not.toContain("marta.ibanez@nordika.es");
      expect(body).not.toContain("12345678Z");
    }
    expect(legal.some(({ body }) => body.includes("⟦NOMBRE_"))).toBe(true);
    // Control: en una sala estándar, con la seudonimización global apagada, el nombre viaja tal cual.
    const ventas = requests.filter((r) => r.room === "ventas");
    expect(ventas.length).toBeGreaterThan(0);
    expect(ventas.some(({ body }) => body.includes("Marta Ibáñez"))).toBe(true);
  });
});

describe("resumen entre salas", () => {
  it("respeta el ACL de quien lo pide y no abre las salas estrictas", async () => {
    const asJulia = await runToEnd(room("direccion"), await start(room("direccion"), "daily_briefing", {}, julia));
    expect(asJulia.run.status).toBe("succeeded");
    const juliaRooms = stepOf(asJulia.run, "relevar").output.data.rooms as Array<{ id: string; strict: boolean; recentMessages: unknown[]; piece: unknown }>;
    const juliaIds = juliaRooms.map((r) => r.id);
    for (const hidden of ["marketing", "tecnologia", "marca"]) expect(juliaIds, hidden).not.toContain(room(hidden));
    expect(juliaIds).toContain(room("producto"));
    expect(juliaIds).not.toContain(room("direccion"));
    const legal = juliaRooms.find((r) => r.id === room("legal"))!;
    expect(legal).toMatchObject({ strict: true, piece: null, recentMessages: [] });
    expect(JSON.stringify(stepOf(asJulia.run, "relevar").output.data.markdown)).not.toMatch(/Marta Ibáñez/);

    const asSeba = await runToEnd(room("direccion"), await start(room("direccion"), "daily_briefing", {}));
    const sebaIds = (stepOf(asSeba.run, "relevar").output.data.rooms as Array<{ id: string }>).map((r) => r.id);
    expect(sebaIds).toContain(room("marketing"));
  });
});
