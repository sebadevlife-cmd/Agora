import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getAgentTemplate } from "../src/modules/agents/config.ts";
import { runtimeOf } from "../src/modules/jobs/runtime.ts";
import { defaultRequiresApproval, getTool } from "../src/modules/tools/registry.ts";
import { executeTool } from "../src/modules/tools/service.ts";
import { getWorkflowTemplate } from "../src/modules/workflows/registry.ts";
import { flattenSteps, parseDefinition } from "../src/modules/workflows/schema.ts";
import { MARKETING_TEMPLATE_KEYS, marketingAgentTemplates, marketingTaskType } from "../src/packs/marketing/agents.ts";
import { mockLog } from "../src/packs/marketing/connectors/base.ts";
import { NO_ANSWER_WHATSAPP, REFERENCE_RECOVERY, tomasContactsDirectly } from "../src/packs/marketing/connectors/outreach.ts";
import { seedMarketing, SQUAD_SEED } from "../src/packs/marketing/seed.ts";
import { marketingWorkflows } from "../src/packs/marketing/workflows.ts";
import { createTestContext, type TestContext } from "./helpers.ts";
import { drain, getRun, runToEnd, step } from "./marketing-support.ts";
import { client, type RuntimeClient } from "./runtime-support.ts";

let t: TestContext;
let seba: RuntimeClient;
let mkt: string;

const artifactsOf = async (type: string) =>
  (await seba.get(`/rooms/${mkt}/artifacts`)).json().artifacts.filter((a: { type: string }) => a.type === type) as Array<{ id: string; title: string; currentRevision: { content: any } }>;
const start = async (key: string, inputs: Record<string, unknown>) => {
  const res = await seba.post(`/rooms/${mkt}/workflows/${key}/runs`, { inputs });
  if (res.statusCode !== 201) throw new Error(`No arrancó ${key}: ${res.body}`);
  return res.json().run.id as string;
};
const mocked = (tool: string) => mockLog.filter((call) => call.tool === tool && call.roomId === mkt);

beforeAll(async () => {
  process.env.MARKETING_CONNECTORS_MODE = "mock";
  t = await createTestContext();
  seba = client(t.app, await t.login("seba"));
  mkt = t.seed.rooms.marketing!;
  await seedMarketing(t.db, t.seed);
});
afterAll(async () => {
  delete process.env.MARKETING_CONNECTORS_MODE;
  await t.close();
});

describe("registro del pack Marketing", () => {
  it("registra las 26 plantillas del Growth Squad con prompt, conocimiento, tools existentes y tipo de tarea", () => {
    expect(MARKETING_TEMPLATE_KEYS).toHaveLength(26);
    expect(new Set(MARKETING_TEMPLATE_KEYS).size).toBe(MARKETING_TEMPLATE_KEYS.length);
    const slots = new Set<string>();
    for (const key of MARKETING_TEMPLATE_KEYS) {
      const template = getAgentTemplate(key)!;
      expect(template, key).toBeTruthy();
      expect(template.systemPrompt).toMatch(/aprobación/);
      expect(template.methodology?.steps.length).toBeGreaterThan(2);
      expect(template.knowledge?.length).toBeGreaterThan(0);
      for (const item of template.knowledge ?? []) slots.add(item.title);
      for (const tool of template.toolIds ?? []) expect(getTool(tool), `${key} → ${tool}`).toBeTruthy();
      expect(["creative", "analysis"]).toContain(marketingTaskType(key));
    }
    expect([...slots]).toEqual(expect.arrayContaining(["Brand book", "Guía de voz", "Personas y audiencias", "Ofertas y catálogo", "Anuncios ganadores"]));
    const tomas = getAgentTemplate("mkt-automation")!;
    expect(tomas.toolIds).toContain("whatsapp.followup_no_answer");
    expect(tomas.toolIds).toContain("retell.create_batch_call");
    expect(tomasContactsDirectly("mkt-automation", "whatsapp.followup_no_answer")).toBe(true);
    expect(tomasContactsDirectly("mkt-automation", "retell.create_phone_call")).toBe(true);
    expect(tomasContactsDirectly("mkt-revops", "retell.create_phone_call")).toBe(false);
    expect(defaultRequiresApproval(getTool("retell.create_phone_call")!)).toBe(true);
    expect(NO_ANSWER_WHATSAPP).toContain("{nombre}");
    expect(NO_ANSWER_WHATSAPP).toContain("{curso}");
    expect(NO_ANSWER_WHATSAPP.toLowerCase()).not.toMatch(/prácticas garantizadas|sin bancos|sin intereses/);
    expect(marketingTaskType("mkt-copy")).toBe("creative");
    expect(marketingTaskType("mkt-media-buyer")).toBe("analysis");
    expect(new Set(marketingAgentTemplates.map((a) => a.squad))).toEqual(new Set(["adquisicion", "retencion", "conversion", "transversal"]));
  });

  it("los 9 flujos validan, usan tools y roles existentes y toda publicación pasa por aprobación", () => {
    expect(marketingWorkflows.map((w) => w.key).sort()).toEqual([
      "campaign_launch", "content_calendar_monthly", "creative_variants_ab", "daily_marketing_report", "growth_sprint", "gtm_prepare_lead", "gtm_sync_replies", "lead_recovery_call_campaign", "speed_to_lead"
    ]);
    for (const workflow of marketingWorkflows) {
      expect(() => parseDefinition(workflow, { toolExists: (id) => Boolean(getTool(id)) }), workflow.key).not.toThrow();
      expect(getWorkflowTemplate(workflow.key)).toBeTruthy();
      for (const { step: s } of flattenSteps(workflow.steps)) {
        if (s.type === "agent_task" && s.role) expect(getAgentTemplate(s.role), `${workflow.key}.${s.id}`).toBeTruthy();
        if (s.type === "tool_call") {
          const tool = getTool(s.tool)!;
          if (tool.risk === "publish") expect(defaultRequiresApproval(tool), s.tool).toBe(true);
        }
      }
    }
    // Los flujos que gastan o contactan tienen además una aprobación humana explícita antes.
    for (const key of ["growth_sprint", "campaign_launch", "creative_variants_ab", "lead_recovery_call_campaign", "content_calendar_monthly"]) {
      expect(flattenSteps(getWorkflowTemplate(key)!.steps).some(({ step: s }) => s.type === "human_approval"), key).toBe(true);
    }
  });
});

describe("seed del pack", () => {
  it("suma el squad a la sala Marketing, el Soul de Growth Squads, la campaña 538/66 y un sprint en curso (idempotente)", async () => {
    await seedMarketing(t.db, t.seed);
    const agents = (await seba.get(`/rooms/${mkt}/agents`)).json().agents as Array<{ id: string; config: { templateKey: string } }>;
    const keys = agents.map((a) => a.config.templateKey);
    for (const member of SQUAD_SEED) expect(keys).toContain(member.template);
    expect(agents.filter((a) => a.config.templateKey === "mkt-revops")).toHaveLength(1);

    const soul = (await seba.get(`/rooms/${mkt}/soul`)).json();
    expect(JSON.stringify(soul)).toContain("Growth Squads");

    const [calls] = await artifactsOf("call_campaign");
    expect(calls!.currentRevision.content.results).toMatchObject({ calls: 538, recovered: 66, recoveryRate: 0.1227 });
    expect(calls!.currentRevision.content.summaryMarkdown).toContain("66");

    const seeded = (await seba.get(`/rooms/${mkt}/workflows/growth_sprint/runs`)).json().runs as Array<{ id: string; status: string }>;
    expect(seeded).toHaveLength(1);
    const run = await getRun(seba, mkt, seeded[0]!.id);
    expect(run.status).toBe("waiting");
    expect(step(run, "hipotesis").status).toBe("succeeded");
    expect(step(run, "aprobar_hipotesis")).toMatchObject({ status: "waiting", input: { message: expect.stringContaining("Sprint 23") } });

    const [schedule] = await t.db.query<{ cron: string }>("SELECT cron FROM schedule WHERE room_id = $1 AND seed_key = 'marketing.daily_report'", [mkt]);
    expect(schedule?.cron).toBe("0 8 * * 1-5");
  });
});

describe("flujos de punta a punta (conectores simulados)", () => {
  it("growth_sprint: el sprint sembrado avanza por curaduría, publicación aprobada, feedback y retro", async () => {
    const [seeded] = (await seba.get(`/rooms/${mkt}/workflows/growth_sprint/runs`)).json().runs;
    const before = mocked("meta.publish_campaign").length;
    const { run, decisions, waits } = await runToEnd(t.app, t.db, seba, mkt, seeded.id);
    expect(run.status, JSON.stringify(run.error)).toBe("succeeded");
    expect(decisions).toEqual(["aprobar_hipotesis:approve", "curaduria:approve", "publicar:approve", "automatizacion:approve"]);
    expect(waits).toEqual(["espera_datos"]);
    expect(["succeeded", "skipped"]).toContain(step(run, "reescritura").status);
    expect(step(run, "creatividades").output.data.content.variants).toHaveLength(3);
    expect(step(run, "borrador_meta").output.data).toMatchObject({ mode: "mock", status: "PAUSED" });
    expect(mocked("meta.publish_campaign").length).toBe(before + 1);

    const [board] = await artifactsOf("sprint_board");
    expect(board!.currentRevision.content).toMatchObject({ phase: "retro", hypotheses: expect.arrayContaining([expect.objectContaining({ status: "aprobada" })]) });
    expect((await artifactsOf("kpi_report")).length).toBeGreaterThan(0);
    expect((await artifactsOf("creative")).find((a) => a.title === "Creatividades · Sprint 23 · Matrícula 2027")).toBeTruthy();
  });

  it("growth_sprint: si la curaduría se rechaza no se crea ni publica nada y va directo a la retro", async () => {
    const runId = await start("growth_sprint", { sprint: "Sprint 24 · Rechazo", objetivo: "Probar la puerta de curaduría" });
    const drafts = mocked("meta.create_campaign_draft").length;
    const { run } = await runToEnd(t.app, t.db, seba, mkt, runId, { reject: ["curaduria"] });
    expect(run.status).toBe("succeeded");
    expect(step(run, "curaduria").status).toBe("rejected");
    for (const id of ["borrador_meta", "publicar", "automatizacion", "lectura"]) expect(step(run, id).status, id).toBe("skipped");
    expect(step(run, "retro").status).toBe("succeeded");
    expect(mocked("meta.create_campaign_draft").length).toBe(drafts);
  });

  it("lead_recovery_call_campaign: CRM → lista depurada → aprobación → llamadas → análisis → CRM actualizado", async () => {
    const runId = await start("lead_recovery_call_campaign", { nombre: "Recuperación enero-octubre", desde: "2026-01-01", hasta: "2026-10-31" });
    await drain(t.app);
    let run = await getRun(seba, mkt, runId);
    expect(step(run, "aprobacion").status).toBe("waiting");
    expect(mocked("retell.create_batch_call")).toHaveLength(0);

    const result = await runToEnd(t.app, t.db, seba, mkt, runId);
    run = result.run;
    expect(run.status, JSON.stringify(run.error)).toBe("succeeded");
    expect(result.decisions).toEqual(["aprobacion:approve", "llamadas:approve"]);
    expect(result.waits).toEqual(["espera"]);

    const stats = step(run, "lista").output.data.stats;
    expect(stats.final).toBeGreaterThan(100);
    expect(stats.duplicates + stats.optOut).toBeGreaterThan(0);
    expect(step(run, "llamadas").output.data).toMatchObject({ mode: "mock", scheduled: stats.final });
    const metrics = step(run, "analisis").output.data.metrics;
    expect(metrics.calls).toBe(stats.final);
    expect(metrics.recovered).toBe(Math.round(stats.final * REFERENCE_RECOVERY));
    const updates = step(run, "analisis").output.data.crmUpdates as Array<{ leadId: number; stage?: string }>;
    expect(step(run, "crm_update").output.data.updated).toBe(updates.length);

    const recovered = updates.find((u) => u.stage === "Recuperado")!;
    const read = await executeTool(runtimeOf(t.app.agora), { toolId: "odoo.read_lead", args: { leadId: recovered.leadId }, actor: t.actor("seba"), roomId: mkt });
    expect(read).toMatchObject({ ok: true, data: { mode: "mock", lead: { stage: "Recuperado" } } });

    const campaign = (await artifactsOf("call_campaign")).find((a) => a.title === "Llamadas · Recuperación enero-octubre")!;
    expect(campaign.currentRevision.content).toMatchObject({ status: "finished", results: { calls: stats.final, recovered: metrics.recovered } });
    expect(step(run, "informe").status).toBe("succeeded");
  });

  it("campaign_launch: brief, producción, aprobación, borradores en pausa y publicación aprobada en Meta y Google", async () => {
    const runId = await start("campaign_launch", { campana: "Matrícula marzo", objetivo: "300 leads a CPL < 20 USD", oferta: "Beca 30 %", audiencia: "Egresados secundarios" });
    const { run, decisions } = await runToEnd(t.app, t.db, seba, mkt, runId);
    expect(run.status, JSON.stringify(run.error)).toBe("succeeded");
    expect(decisions).toEqual(["aprobacion:approve", "publicar_meta:approve", "publicar_google:approve"]);
    expect(step(run, "borrador_google").output.data.campaignResourceName).toMatch(/^customers\/0\/campaigns\//);
    expect(step(run, "publicar_google").output.data.status).toBe("ENABLED");
    expect((await artifactsOf("campaign_brief")).map((a) => a.title)).toContain("Brief · Matrícula marzo");
    expect((await artifactsOf("ad_set_plan")).map((a) => a.title)).toContain("Plan de anuncios · Matrícula marzo");
  });

  it("creative_variants_ab: sin aprobación no se publica; aprobado, elige la ganadora por CTR", async () => {
    const rejected = await start("creative_variants_ab", { campana: "Test rechazado", concepto: "Salida laboral en 12 meses" });
    const publishes = mocked("meta.publish_campaign").length;
    const denied = await runToEnd(t.app, t.db, seba, mkt, rejected, { reject: ["publicar"] });
    expect(denied.run.status).toBe("failed");
    expect(step(denied.run, "publicar").status).toBe("rejected");
    expect(mocked("meta.publish_campaign").length).toBe(publishes);

    const runId = await start("creative_variants_ab", { campana: "Test reels", concepto: "Testimonio de egresada" });
    const { run, waits } = await runToEnd(t.app, t.db, seba, mkt, runId);
    expect(run.status, JSON.stringify(run.error)).toBe("succeeded");
    expect(waits).toEqual(["esperar"]);
    expect(step(run, "lectura").output.data.rows).toHaveLength(2);
    expect(step(run, "ganador").output.data).toMatchObject({ winner: expect.stringMatching(/Test reels · [AB]/), confidence: expect.any(Number) });
  });

  it("daily_marketing_report y content_calendar_monthly terminan con su informe y su borrador", async () => {
    const daily = await runToEnd(t.app, t.db, seba, mkt, await start("daily_marketing_report", { desde: "2026-11-27", hasta: "2026-11-27" }));
    expect(daily.run.status, JSON.stringify(daily.run.error)).toBe("succeeded");
    expect(daily.decisions).toEqual([]);
    expect(step(daily.run, "kpis").output.data.kpis).toMatchObject({ spend: expect.any(Number), leads: expect.any(Number) });
    expect((await artifactsOf("kpi_report")).map((a) => a.title)).toContain("KPIs · 2026-11-27 a 2026-11-27");

    const calendar = await runToEnd(t.app, t.db, seba, mkt, await start("content_calendar_monthly", { mes: "2026-12" }));
    expect(calendar.run.status, JSON.stringify(calendar.run.error)).toBe("succeeded");
    expect(calendar.decisions).toEqual(["aprobacion:approve"]);
    expect(step(calendar.run, "newsletter").output.data).toMatchObject({ mode: "mock", status: "draft" });
    const [entries] = (await artifactsOf("content_calendar")).map((a) => a.currentRevision.content.entries);
    expect(entries.length).toBeGreaterThan(5);
  });

  it("las tools de publicación no corren fuera de un trabajo con aprobación", async () => {
    const rt = runtimeOf(t.app.agora);
    for (const [toolId, args] of [
      ["meta.publish_campaign", { campaignId: "120200000000001" }],
      ["google_ads.publish_campaign", { campaignResourceName: "customers/1/campaigns/2" }],
      ["retell.create_batch_call", { name: "x", contacts: [{ ref: "lead_1", phone: "+5491100000000" }] }],
      ["mailing.send_campaign", { campaignId: 1 }],
      ["whatsapp.send_template", { to: "+5491100000000", template: "dossier_curso" }],
      ["n8n.trigger_workflow", { webhookPath: "agora/x" }]
    ] as const) {
      const result = await executeTool(rt, { toolId, args, actor: t.actor("seba"), roomId: mkt });
      expect(result, toolId).toMatchObject({ ok: false, error: { code: "approval_requires_job" } });
    }
  });
});
