import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { registerModelProvider } from "../src/modules/agents/models/index.ts";
import type { ModelRequest } from "../src/modules/agents/models/types.ts";
import { runtimeOf } from "../src/modules/jobs/runtime.ts";
import { executeTool, type ToolResult } from "../src/modules/tools/service.ts";
import { mockLog } from "../src/packs/marketing/connectors/base.ts";
import { mockBatchResults } from "../src/packs/marketing/connectors/outreach.ts";
import { seedMarketing } from "../src/packs/marketing/seed.ts";
import { sign } from "../src/packs/marketing/webhooks.ts";
import { createTestContext, type TestContext } from "./helpers.ts";
import { drain, getRun, runToEnd, step } from "./marketing-support.ts";
import { client, type RuntimeClient } from "./runtime-support.ts";

let t: TestContext;
let seba: RuntimeClient;
let mkt: string;

const run = (toolId: string, args: Record<string, unknown>) =>
  executeTool(runtimeOf(t.app.agora), { toolId, args, actor: t.actor("seba"), roomId: mkt });
const data = (result: ToolResult): any => {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.data;
};
const setSecret = async (name: string, value: string) => {
  const res = await seba.put(`/secrets/${name}`, { value });
  expect(res.statusCode, res.body).toBeLessThan(300);
};
const hook = (provider: string, raw: string, headers: Record<string, string> = {}) =>
  t.app.inject({ method: "POST", url: `/api/v1/hooks/marketing/${provider}/${mkt}`, headers: { "content-type": "application/json", ...headers }, payload: raw });
const count = async (sql: string, params: unknown[]) => Number((await t.db.query<{ n: string | number }>(sql, params))[0]!.n);
const messageCount = () => count("SELECT count(*) AS n FROM message WHERE room_id = $1", [mkt]);
const lastMessage = async () =>
  (await t.db.query<{ text: string }>("SELECT text FROM message WHERE room_id = $1 ORDER BY created_at DESC LIMIT 1", [mkt]))[0]!.text;
const speedRuns = () => count("SELECT count(*) AS n FROM workflow_run WHERE room_id = $1 AND workflow_key = 'speed_to_lead'", [mkt]);

beforeAll(async () => {
  process.env.MARKETING_CONNECTORS_MODE = "mock";
  t = await createTestContext();
  seba = client(t.app, await t.login("seba"));
  mkt = t.seed.rooms.marketing!;
  await seedMarketing(t.db, t.seed);
});
afterAll(async () => {
  delete process.env.MARKETING_CONNECTORS_MODE;
  vi.unstubAllGlobals();
  await t.close();
});

describe("contratos de los conectores simulados", () => {
  it("Odoo: filtra por fechas y etapas, es determinista y la lista de llamadas deduplica y saca bajas", async () => {
    const args = { dateFrom: "2026-01-01", dateTo: "2026-10-31", stages: ["Sin respuesta", "Perdido"], limit: 2000 };
    const first = data(await run("odoo.search_leads", args));
    expect(first.mode).toBe("mock");
    expect(first.total).toBeGreaterThan(300);
    for (const lead of first.leads) {
      expect(["Sin respuesta", "Perdido"]).toContain(lead.stage);
      expect(lead.createdAt.slice(0, 10) >= "2026-01-01" && lead.createdAt.slice(0, 10) <= "2026-10-31").toBe(true);
      expect(lead.ref).toBe(`lead_${lead.id}`);
    }
    expect(data(await run("odoo.search_leads", args)).leads).toEqual(first.leads);

    const list = data(await run("leads.prepare_call_list", { leads: first.leads, campaign: "Test" }));
    const { stats } = list;
    expect(stats.input).toBe(first.leads.length);
    expect(stats.duplicates).toBeGreaterThan(0);
    expect(stats.final).toBe(stats.input - stats.duplicates - stats.optOut - stats.noPhone - stats.truncated);
    expect(new Set(list.contacts.map((c: { phone: string }) => c.phone)).size).toBe(stats.final);
    for (const preview of list.preview) expect(preview.phone).not.toMatch(/\d{4}-?\d{4}$/);
  });

  it("Odoo: los cambios de etapa y notas quedan visibles en lecturas posteriores", async () => {
    const lead = data(await run("odoo.search_leads", { stages: ["Perdido"], limit: 1 })).leads[0];
    const updated = data(await run("odoo.update_leads", { updates: [{ leadId: lead.id, stage: "Recuperado", note: "Volvió a interesarse." }] }));
    expect(updated).toMatchObject({ mode: "mock", updated: 1, moved: 1 });
    expect(data(await run("odoo.read_lead", { leadId: lead.id })).lead).toMatchObject({ stage: "Recuperado", notes: ["Volvió a interesarse."] });
  });

  it("Meta: los totales suman las filas, el período es estable y los borradores quedan en PAUSED", async () => {
    const args = { dateFrom: "2026-11-01", dateTo: "2026-11-27" };
    const insights = data(await run("meta.get_insights", args));
    expect(insights.rows.length).toBeGreaterThan(0);
    const spend = insights.rows.reduce((sum: number, row: { spend: number }) => sum + row.spend, 0);
    const leads = insights.rows.reduce((sum: number, row: { leads: number }) => sum + row.leads, 0);
    expect(insights.totals.spend).toBeCloseTo(spend, 2);
    expect(insights.totals.leads).toBe(leads);
    expect(insights.period).toEqual({ from: "2026-11-01", to: "2026-11-27" });
    expect(data(await run("meta.get_insights", args)).rows).toEqual(insights.rows);

    const draft = data(await run("meta.create_campaign_draft", { name: "Contrato", adSets: [{ name: "AR 25-45", dailyBudget: 20 }] }));
    expect(JSON.stringify(draft)).toContain("PAUSED");
    expect(mockLog.some((call) => call.tool === "meta.create_campaign_draft" && call.roomId === mkt)).toBe(true);
  });

  it("Retell: una campaña simulada de 538 contactos recupera exactamente 66 y es determinista", () => {
    const contacts = Array.from({ length: 538 }, (_, i) => ({ ref: `lead_${i + 1}`, phone: `+54911${String(40000000 + i)}` }));
    const results = mockBatchResults("batch_ref", contacts);
    expect(results).toHaveLength(538);
    expect(results.filter((r) => r.outcome === "recovered")).toHaveLength(66);
    expect(new Set(results.map((r) => r.ref)).size).toBe(538);
    expect(mockBatchResults("batch_ref", contacts)).toEqual(results);
    for (const r of results.filter((x) => x.outcome === "no_answer")) expect(r.durationSeconds).toBe(0);
  });
});

describe("modo real", () => {
  it("con mode=live y sin secreto falla explícitamente; con secreto habla JSON-RPC con Odoo", async () => {
    expect((await seba.put(`/rooms/${mkt}/tools/odoo.search_leads`, { config: { mode: "live" } })).statusCode).toBe(200);
    expect(await run("odoo.search_leads", { limit: 5 })).toMatchObject({ ok: false, error: { code: "connector_not_configured" } });

    await setSecret("odoo.credentials", JSON.stringify({ url: "https://acme.odoo.test", db: "acme", login: "bot@acme.test", apiKey: "odoo-key-123" }));
    const calls: Array<{ url: string; body: any }> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: { body: string }) => {
      const body = JSON.parse(init.body);
      calls.push({ url, body });
      const { service, method, args } = body.params;
      let result: unknown = null;
      if (service === "common" && method === "authenticate") result = 7;
      else if (args[3] === "crm.lead" && args[4] === "search_count") result = 1;
      else if (args[3] === "crm.lead" && args[4] === "search_read") {
        result = [{ id: 42, name: "Consulta", contact_name: "Rosa Benítez", email_from: "rosa@acme.test", phone: false, mobile: "+54 9 11 5000-1234", stage_id: [3, "Perdido"], source_id: [1, "Meta Ads"], create_date: "2026-03-04 10:00:00", description: false }];
      }
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }), { status: 200, headers: { "content-type": "application/json" } });
    }));
    try {
      const result = data(await run("odoo.search_leads", { dateFrom: "2026-03-01", stages: ["Perdido"], limit: 5 }));
      expect(result).toMatchObject({ mode: "live", total: 1, count: 1 });
      expect(result.leads[0]).toEqual({
        id: 42, ref: "lead_42", name: "Rosa Benítez", email: "rosa@acme.test", phone: "+54 9 11 5000-1234", stage: "Perdido",
        source: "Meta Ads", createdAt: "2026-03-04T10:00:00", optOut: false, notes: []
      });
      expect(calls.every((call) => call.url === "https://acme.odoo.test/jsonrpc")).toBe(true);
      expect(calls[0]!.body.params).toEqual({ service: "common", method: "authenticate", args: ["acme", "bot@acme.test", "odoo-key-123", {}] });
      const read = calls.find((call) => call.body.params.args[4] === "search_read")!.body.params.args;
      expect(read.slice(0, 6)).toEqual(["acme", 7, "odoo-key-123", "crm.lead", "search_read", [[["create_date", ">=", "2026-03-01 00:00:00"], ["stage_id.name", "in", ["Perdido"]]]]]);
      expect(await count("SELECT count(*) AS n FROM marketing_sensitive_name WHERE room_id = $1 AND name = '5000-1234'", [mkt])).toBe(1);
      expect(read[6]).toMatchObject({ limit: 5, order: "create_date asc" });
      // El nombre del contacto queda registrado para seudonimizarlo ante modelos externos.
      expect(await count("SELECT count(*) AS n FROM marketing_sensitive_name WHERE room_id = $1 AND name = 'Rosa Benítez'", [mkt])).toBe(1);
    } finally {
      vi.unstubAllGlobals();
      await seba.put(`/rooms/${mkt}/tools/odoo.search_leads`, { config: { mode: "mock" } });
    }
  });
});

describe("webhooks entrantes", () => {
  const typeformBody = (eventId: string) => JSON.stringify({
    event_id: eventId,
    event_type: "form_response",
    form_response: {
      form_id: "fx1", token: `tok-${eventId}`, submitted_at: "2026-11-27T10:00:00Z",
      definition: { title: "Inscripción 2027" },
      answers: [
        { type: "text", field: { ref: "nombre", type: "short_text" }, text: "Ramona Quiroga" },
        { type: "email", field: { ref: "mail", type: "email" }, email: "ramona@correo.test" },
        { type: "phone_number", field: { ref: "tel", type: "phone_number" }, phone_number: "+5491155554444" }
      ]
    }
  });

  it("Typeform: sin secreto 401; firma inválida 401 sin registrar; válido arranca el speed-to-lead una sola vez", async () => {
    const raw = typeformBody("evt_tf_1");
    expect((await hook("typeform", raw, { "typeform-signature": sign.typeform("x", raw) })).json().error.code).toBe("webhook_not_configured");

    await setSecret("typeform.webhook", "tf-secret");
    const bad = await hook("typeform", raw, { "typeform-signature": sign.typeform("otro", raw) });
    expect(bad.statusCode).toBe(401);
    expect(bad.json().error.code).toBe("invalid_signature");
    const tampered = await hook("typeform", raw.replace("Ramona", "Ramón"), { "typeform-signature": sign.typeform("tf-secret", raw) });
    expect(tampered.statusCode).toBe(401);
    expect(await count("SELECT count(*) AS n FROM marketing_webhook_event WHERE room_id = $1 AND provider = 'typeform'", [mkt])).toBe(0);

    const runsBefore = await speedRuns();
    const ok = await hook("typeform", raw, { "typeform-signature": sign.typeform("tf-secret", raw) });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json()).toMatchObject({ ok: true, processed: 1, duplicates: 0 });
    const runId = ok.json().events[0].runId as string;
    expect(runId).toBeTruthy();
    expect(await speedRuns()).toBe(runsBefore + 1);
    const text = await lastMessage();
    expect(text).toContain("Typeform");
    expect(text).not.toContain("5555");
    expect(text).not.toContain("Ramona");

    const messages = await messageCount();
    const replay = await hook("typeform", raw, { "typeform-signature": sign.typeform("tf-secret", raw) });
    expect(replay.json()).toMatchObject({ processed: 0, duplicates: 1, events: [{ status: "duplicate", runId }] });
    expect(await messageCount()).toBe(messages);
    expect(await speedRuns()).toBe(runsBefore + 1);

    // El lead entra al CRM y la llamada espera aprobación antes de salir.
    await drain(t.app);
    let current = await getRun(seba, mkt, runId);
    expect(step(current, "crm").status).toBe("succeeded");
    expect(step(current, "llamada").status).toBe("waiting");
    expect(mockLog.some((call) => call.tool === "retell.create_phone_call" && call.roomId === mkt)).toBe(false);
    const done = await runToEnd(t.app, t.db, seba, mkt, runId);
    current = done.run;
    expect(current.status, JSON.stringify(current.error)).toBe("succeeded");
    expect(done.decisions[0]).toBe("llamada:approve");
    expect(mockLog.some((call) => call.tool === "retell.create_phone_call" && call.roomId === mkt)).toBe(true);
  });

  it("WhatsApp: verifica la suscripción, valida la firma, enmascara el teléfono y no duplica", async () => {
    await setSecret("whatsapp.webhook", JSON.stringify({ appSecret: "wa-app-secret", verifyToken: "verifica-123" }));
    const verify = await t.app.inject({ method: "GET", url: `/api/v1/hooks/marketing/whatsapp/${mkt}?hub.mode=subscribe&hub.verify_token=verifica-123&hub.challenge=987654` });
    expect(verify.statusCode).toBe(200);
    expect(verify.body).toBe("987654");
    const wrong = await t.app.inject({ method: "GET", url: `/api/v1/hooks/marketing/whatsapp/${mkt}?hub.mode=subscribe&hub.verify_token=nope&hub.challenge=1` });
    expect(wrong.statusCode).toBe(403);

    const raw = JSON.stringify({
      object: "whatsapp_business_account",
      entry: [{ id: "waba", changes: [{ field: "messages", value: {
        contacts: [{ wa_id: "5491166667777", profile: { name: "Ernesto Paz" } }],
        messages: [{ id: "wamid.AAA1", from: "5491166667777", type: "text", text: { body: "Hola, quiero el dossier" } }],
        statuses: [{ id: "wamid.OUT1", status: "delivered" }]
      } }] }]
    });
    expect((await hook("whatsapp", raw, { "x-hub-signature-256": sign.whatsapp("otro", raw) })).statusCode).toBe(401);
    const ok = await hook("whatsapp", raw, { "x-hub-signature-256": sign.whatsapp("wa-app-secret", raw) });
    expect(ok.json()).toMatchObject({ processed: 1, ignored: 1, duplicates: 0 });
    const text = await lastMessage();
    expect(text).toContain("quiero el dossier");
    expect(text).not.toContain("5491166667777");
    expect(text).not.toContain("6666-7777");

    const messages = await messageCount();
    const replay = await hook("whatsapp", raw, { "x-hub-signature-256": sign.whatsapp("wa-app-secret", raw) });
    expect(replay.json()).toMatchObject({ processed: 0, ignored: 0, duplicates: 2 });
    expect(await messageCount()).toBe(messages);
    expect(await count("SELECT count(*) AS n FROM marketing_sensitive_name WHERE room_id = $1 AND name = 'Ernesto Paz'", [mkt])).toBe(1);
  });

  it("Retell: rechaza firmas vencidas, ignora call_started y publica el resultado de call_analyzed", async () => {
    await setSecret("retell.credentials", JSON.stringify({ apiKey: "retell-key" }));
    const analyzed = JSON.stringify({
      event: "call_analyzed",
      call: {
        call_id: "call_777", call_status: "ended", duration_ms: 95_000, disconnection_reason: "user_hangup",
        metadata: { ref: "lead_12" },
        call_analysis: { user_sentiment: "Positive", call_summary: "Quiere el dossier y una asesoría.", custom_analysis_data: { lead_recovered: true } }
      }
    });
    const stale = await hook("retell", analyzed, { "x-retell-signature": sign.retell("retell-key", analyzed, Date.now() - 10 * 60_000) });
    expect(stale.statusCode).toBe(401);
    expect((await hook("retell", analyzed, { "x-retell-signature": sign.retell("otra", analyzed) })).statusCode).toBe(401);

    const started = JSON.stringify({ event: "call_started", call: { call_id: "call_777" } });
    expect((await hook("retell", started, { "x-retell-signature": sign.retell("retell-key", started) })).json()).toMatchObject({ processed: 0, ignored: 1 });

    const ok = await hook("retell", analyzed, { "x-retell-signature": sign.retell("retell-key", analyzed) });
    expect(ok.json()).toMatchObject({ processed: 1 });
    const text = await lastMessage();
    expect(text).toContain("lead_12");
    expect(text).toContain("lead recuperado");
    expect(text).toContain("95 s");
    const again = await hook("retell", analyzed, { "x-retell-signature": sign.retell("retell-key", analyzed) });
    expect(again.json()).toMatchObject({ duplicates: 1 });
  });

  it("n8n: un lead firmado arranca el speed-to-lead y el reintento no lo repite", async () => {
    await setSecret("n8n.webhook", "n8n-shared");
    const raw = JSON.stringify({ eventId: "n8n-lead-1", type: "lead", lead: { name: "Clara Ibáñez", phone: "+5491177778888", origin: "Landing" } });
    expect((await hook("n8n", raw, { "x-agora-signature": sign.n8n("mal", raw) })).statusCode).toBe(401);
    const before = await speedRuns();
    const ok = await hook("n8n", raw, { "x-agora-signature": sign.n8n("n8n-shared", raw) });
    expect(ok.json()).toMatchObject({ processed: 1 });
    expect(ok.json().events[0].runId).toBeTruthy();
    expect(await lastMessage()).not.toContain("7777-8888");
    expect((await hook("n8n", raw, { "x-agora-signature": sign.n8n("n8n-shared", raw) })).json()).toMatchObject({ duplicates: 1 });
    expect(await speedRuns()).toBe(before + 1);
  });

  it("una sala inexistente responde 404", async () => {
    const raw = JSON.stringify({ eventId: "x" });
    const res = await t.app.inject({ method: "POST", url: "/api/v1/hooks/marketing/n8n/00000000-0000-4000-8000-000000000000", headers: { "content-type": "application/json" }, payload: raw });
    expect(res.statusCode).toBe(404);
  });
});

describe("PII de leads ante modelos externos", () => {
  it("los nombres, correos y teléfonos del CRM salen seudonimizados hacia el modelo", async () => {
    const requests: string[] = [];
    registerModelProvider({
      id: "mkt-capture",
      external: true,
      available: () => true,
      defaultModel: () => "eco",
      async generate(request: ModelRequest) {
        requests.push(JSON.stringify(request));
        return { text: "Listo: preparé el contacto por referencia.", toolCalls: [], provider: "mkt-capture", model: request.model };
      }
    });
    const agents = (await seba.get(`/rooms/${mkt}/agents`)).json().agents as Array<{ id: string; config: { templateKey: string } }>;
    const revops = agents.find((a) => a.config.templateKey === "mkt-revops")!;
    expect((await seba.put(`/rooms/${mkt}/agents/${revops.id}/config`, { model: "mkt-capture:eco" })).statusCode).toBe(200);

    const put = await seba.put(`/rooms/${mkt}/workflows/pii-check`, {
      name: "Chequeo PII",
      steps: [
        { id: "crm", type: "tool_call", name: "CRM", tool: "odoo.search_leads", args: { stages: ["Perdido"], limit: 3 } },
        { id: "repaso", type: "agent_task", name: "Repaso", role: "RevOps", editArtifact: false, instruction: "Prepará el contacto de estos leads: {{ steps.crm.output.data.leads }}" }
      ]
    });
    expect(put.statusCode, put.body).toBe(200);
    const started = await seba.post(`/rooms/${mkt}/workflows/pii-check/runs`, { inputs: {} });
    expect(started.statusCode, started.body).toBe(201);
    const { run } = await runToEnd(t.app, t.db, seba, mkt, started.json().run.id);
    expect(run.status, JSON.stringify(run.error)).toBe("succeeded");

    const leads = step(run, "crm").output.data.leads as Array<{ name: string; email: string | null; phone: string | null }>;
    expect(leads).toHaveLength(3);
    expect(requests.length).toBeGreaterThan(0);
    const all = requests.join("\n");
    for (const lead of leads) {
      expect(all).not.toContain(lead.name);
      for (const part of lead.name.split(" ")) expect(all).not.toContain(part);
      if (lead.email) expect(all).not.toContain(lead.email);
      if (lead.phone) expect(all).not.toContain(lead.phone.slice(-9));
    }
    expect(all).toContain("⟦NOMBRE_");
    expect(all).toContain("lead_");
  });
});
