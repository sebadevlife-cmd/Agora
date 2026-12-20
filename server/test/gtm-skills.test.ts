import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { createTestContext, type TestContext, type ApiClient } from "./helpers.ts";
import { runtimeOf, type Runtime } from "../src/modules/jobs/runtime.ts";
import { registerJobHandler } from "../src/modules/jobs/queue.ts";
import { googleFor } from "../src/integrations/google/integration.ts";
import { vaultOf } from "../src/modules/vault/module.ts";
import { executeTool } from "../src/modules/tools/service.ts";
import { getTool, listTools } from "../src/modules/tools/registry.ts";
import { loadAgentConfig } from "../src/modules/agents/config.ts";
import { skillIds, skills, gtmIntent, selectGtmTools } from "../src/modules/prospecting/skills.ts";
import { inspectDns } from "../src/modules/prospecting/health.ts";
import { dispatch, dailyCap } from "../src/modules/prospecting/queue.ts";
import * as research from "../src/modules/prospecting/research.ts";
import { seedMarketing } from "../src/packs/marketing/seed.ts";
import { newId } from "../src/lib/ids.ts";
let t: TestContext, api: ApiClient, rt: Runtime, roomId: string, base: string;
const mailbox = "seba@estudionorte.test";
const token = "g".repeat(40);
const actor = (slug: string) => ({
  orgId: t.seed.orgId,
  principal: { type: "agent" as const, id: t.seed.agents[slug]! },
});
const call = (slug: string, id: string, args: object = {}) =>
  executeTool(rt, { actor: actor(slug), roomId, toolId: "gtm." + id, args });
beforeAll(async () => {
  t = await createTestContext();
  await seedMarketing(t.db, t.seed);
  rt = runtimeOf(t.app.agora);
  roomId = t.seed.rooms.marketing!;
  base = "/rooms/" + roomId + "/prospecting";
  api = t.as(await t.login("seba"));
  const vault = vaultOf(rt);
  await vault.put(t.db, t.actor("seba"), "gtm.hunter", "test");
  await vault.put(t.db, t.actor("seba"), "gtm.inbound", token);
  await vault.put(
    t.db,
    t.actor("seba"),
    "gtm.brevo",
    JSON.stringify({ senderEmail: mailbox, senderName: "Seba", apiKey: "FAKE" }),
  );
  const start = await api.get(
    "/integrations/google/oauth/start?features=gmail_read,gmail_compose,calendar_read,calendar_write",
  );
  const consent = await t.app.inject({ method: "GET", url: start.headers.location as string });
  const back = new URL(consent.headers.location as string);
  expect((await api.get(back.pathname.replace("/api/v1", "") + back.search)).statusCode).toBe(302);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  rt.env.autorun = false;
});
afterAll(async () => {
  await t.close();
});
registerJobHandler("test.gtm", {
  run: (ctx) =>
    executeTool(ctx.runtime, {
      actor: actor(String(ctx.job.payload.slug)),
      toolId: "gtm." + ctx.job.payload.id,
      roomId: ctx.job.room_id!,
      args: ctx.job.payload.args,
      job: ctx,
      stepKey: "action",
    }),
});
async function approved(slug: string, id: string, args: object) {
  const { job } = await rt.queue.enqueue({
    orgId: t.seed.orgId,
    roomId,
    kind: "test.gtm",
    idempotencyKey: newId(),
    payload: { slug, id, args },
    createdBy: t.actor("seba").principal,
  });
  await rt.queue.drain();
  const [item] = (await api.get("/rooms/" + roomId + "/approvals?status=pending")).json().approvals;
  expect(item).toMatchObject({ toolId: "gtm." + id });
  const approval = await api.post("/rooms/" + roomId + "/approvals/" + item.id + "/approve");
  expect(approval.statusCode, approval.body).toBe(200);
  await rt.queue.drain();
  return (await rt.queue.get(job.id))!.result as any;
}
async function create(autonomy: number, address?: string) {
  const res = await api.post(base, {
    name: "Formación",
    offer: "Taller",
    segment: "Academias",
    persona: "Dirección",
    market: "España",
    cta: "¿Charlamos?",
    start: 0,
    end: 24,
    follow: 1,
  });
  expect(res.statusCode, res.body).toBe(200);
  const campaignId = res.json().id,
    path = base + "/" + campaignId;
  if (autonomy) {
    const auth = await api.post(path + "/skills", { version: 1, autonomy, hunterLimit: 7, ramp: true });
    expect(auth.statusCode, auth.body).toBe(200);
  }
  if (address) await api.post(path + "/import", { sheet: "email,empresa,cargo\n" + address + ",Norte,Dirección" });
  const view = (await api.get(path)).json();
  const scope = { campaignId, campaignVersion: view.campaign.version },
    p = view.contacts[0];
  return { path, scope, p, input: { ...scope, contactId: p?.id, version: p?.version } };
}
function providers() {
  const stub = vi.fn(async (url: string) => {
    const u = new URL(url);
    if (u.pathname.endsWith("/discover"))
      return Response.json({ data: [{ domain: "north.example", organization: "Norte" }] });
    if (u.pathname.endsWith("/domain-search"))
      return Response.json({ data: { emails: [{ value: "hunter@north.example", position: "Dirección" }] } });
    if (u.pathname.endsWith("/email-verifier"))
      return Response.json({ data: { email: u.searchParams.get("email"), status: "valid" } });
    if (u.pathname.endsWith("/smtp/email")) return Response.json({ messageId: "brevo-test" });
    throw Error("Unexpected request");
  });
  vi.stubGlobal("fetch", stub);
  return stub;
}
it("asigna nueve habilidades a siete especialistas y rechaza roles ajenos aun sin configuración del cliente", async () => {
  expect(skills).toHaveLength(9);
  const roles = new Set(skills.map((s) => s.role));
  expect(roles.size).toBe(7);
  for (const id of new Set([...roles].flatMap(skillIds))) expect(getTool(id)?.category).toBe("gtm");
  expect(listTools().filter((t) => t.category === "gtm")).toHaveLength(new Set([...roles].flatMap(skillIds)).size);
  expect(gtmIntent("enriquecé los leads")).toBe(true);
  expect(gtmIntent("diseñá un logotipo")).toBe(false);
  const ids = ["gtm.pipeline", "gtm.plan", "whatsapp.send_text", "retell.create_phone_call"];
  expect(selectGtmTools(ids, "marketing", "Plan de prospección")).toEqual(ids.slice(0, 2));
  expect(selectGtmTools(ids, "marketing", "Llamar por teléfono")).toEqual(ids.slice(2));
  expect(selectGtmTools(ids, "ventas", "GTM")).toEqual(ids.slice(2));
  const axel = await loadAgentConfig(t.db, t.seed.orgId, roomId, actor("axel").principal.id, "rules");
  expect(axel?.config.toolIds).toContain("gtm.discover");
  expect(axel?.config.toolIds).not.toContain("gtm.verify");
  expect(await call("axel", "pipeline")).toMatchObject({ ok: true });
  expect(await call("axel", "verify")).toMatchObject({ ok: false, error: { code: "gtm_scope" } });
  expect(await call("camila", "pipeline")).toMatchObject({ ok: false, error: { code: "gtm_scope" } });
  expect(await call("tomas", "book")).toMatchObject({ ok: false, error: { code: "gtm_scope" } });
});
it("respeta autonomía, campos cerrados, permisos de gasto y versiones", async () => {
  const { path, input } = await create(0, "test@north.example");
  const message = { subject: "Consulta", body: "¿Lo vemos?" };
  expect(await call("joaquin", "draft", { ...input, message })).toMatchObject({ error: { code: "gtm_read_only" } });
  const settings = { version: 1, autonomy: 1, hunterLimit: 0, ramp: false };
  expect((await api.post(path + "/skills", settings)).statusCode).toBe(200);
  expect((await api.post(path + "/skills", settings)).statusCode).toBe(409);
  const args = { ...input, campaignVersion: 2, message };
  expect(await call("joaquin", "draft", args)).toMatchObject({ error: { code: "approval_requires_job" } });
  expect(await approved("joaquin", "draft", args)).toMatchObject({ ok: true, data: { version: 2 } });
  expect((await api.post(path + "/skills", { ...settings, version: 2, autonomy: 2 })).statusCode).toBe(200);
  const live = { ...input, campaignVersion: 3, version: 2 };
  expect(await call("rocio", "verify", live)).toMatchObject({ error: { code: "approval_requires_job" } });
  expect(await call("joaquin", "draft", { ...live, message, send: true })).toMatchObject({
    error: { code: "invalid_args" },
  });
  expect(await call("joaquin", "draft", { ...live, message, version: 1 })).toMatchObject({
    error: { code: "gtm_changed" },
  });
  expect(await call("joaquin", "draft", { ...live, message })).toMatchObject({ ok: true });
  expect((await api.get(path)).json().contacts[0]).toMatchObject({ stage: "draft", version: 3 });
});
it("acota gasto, deduplica, comprueba evidencia y conserva trazabilidad sin revelar el correo", async () => {
  const stub = providers();
  const { scope, path } = await create(3);
  expect(await call("axel", "discover", scope)).toMatchObject({ ok: true, data: { added: 1 } });
  const p = (await api.get(path)).json().contacts[0];
  const input = { ...scope, contactId: p.id, version: p.version };
  expect(await call("rocio", "verify", input)).toMatchObject({ ok: true, data: { verified: "valid" } });
  expect(await call("axel", "discover", scope)).toMatchObject({ error: { code: "gtm_budget" } });
  expect(stub).toHaveBeenCalledTimes(3);
  const quote = "Abrimos una academia en Madrid";
  vi.spyOn(research, "readHome").mockResolvedValue({ domain: "north.example", text: quote });
  expect(await call("rocio", "evidence", { ...input, version: 2, quote: "Abrimos una sede en Roma" })).toMatchObject({
    error: { code: "gtm_evidence" },
  });
  expect(await call("rocio", "evidence", { ...input, version: 2, quote })).toMatchObject({
    ok: true,
    data: { version: 3 },
  });
  expect(
    await call("axel", "qualify", { ...input, version: 3, priority: "high", reason: "Dirección y apertura" }),
  ).toMatchObject({ ok: true });
  const contact = await call("joaquin", "contact", { campaignId: scope.campaignId, contactId: p.id });
  expect(JSON.stringify(contact)).toContain(quote);
  expect(JSON.stringify(contact)).not.toContain(p.email);
  expect(await call("tomas", "plan", { campaignId: scope.campaignId })).toMatchObject({
    ok: true,
    data: { tasks: [{ task: "Joaquín · borrador" }] },
  });
  expect((await api.post(path + "/import", { sheet: "email,empresa\n" + p.email + ",Norte" })).json().duplicates).toBe(
    1,
  );
});
it("serializa dos búsquedas, contabiliza errores y bloquea una autorización revocada", async () => {
  const stub = providers();
  const { scope } = await create(3);
  stub.mockRejectedValueOnce(Error("offline"));
  const first = await Promise.all([call("axel", "discover", scope), call("axel", "discover", scope)]);
  expect(first.map((r) => !r.ok && r.error.code).sort()).toEqual(["gtm_budget", "gtm_hunter"]);
  expect(stub).toHaveBeenCalledTimes(1);
  const second = await create(3);
  await t.db.query("UPDATE gtm_campaign SET skill_owner=$1 WHERE id=$2", [newId(), second.scope.campaignId]);
  expect(await call("axel", "discover", second.scope)).toMatchObject({ ok: false });
  expect(stub).toHaveBeenCalledTimes(1);
  const denied = await t.db.query(
    "SELECT status FROM tool_audit WHERE room_id=$1 AND tool_id='gtm.discover' AND status='error'",
    [roomId],
  );
  expect(denied.length).toBeGreaterThanOrEqual(3);
});
it("ejecuta el flujo nativo de cuatro especialistas sin enviar ni pisar ediciones", async () => {
  const stub = providers();
  const { input, path } = await create(3, "team@north.example");
  const url = "/rooms/" + roomId + "/workflows/gtm_prepare_lead/runs";
  const started = await api.post(url, { inputs: input, idempotencyKey: "prep-gtm" });
  expect(started.statusCode, started.body).toBe(201);
  await rt.queue.drain();
  const run = (await api.get(url + "/" + started.json().run.id)).json().run;
  expect(run.status, JSON.stringify(run.error)).toBe("succeeded");
  const agents = run.steps.filter((s: any) => s.agentId).map((s: any) => s.agentId);
  expect(agents).toEqual(["rocio", "axel", "joaquin", "tomas"].map((k) => actor(k).principal.id));
  expect((await api.get(path)).json().contacts[0]).toMatchObject({ stage: "draft", version: 4 });
  expect(stub).toHaveBeenCalledTimes(1);
  const duplicate = await api.post(url, { inputs: input, idempotencyKey: "prep-gtm" });
  expect(duplicate.statusCode).toBe(200);
  expect(duplicate.json().run.id).toBe(run.id);
  const message = { subject: "Editado", body: "Contenido guardado" };
  await call("joaquin", "draft", { ...input, version: 4, message });
  const again = await api.post(url, { inputs: { ...input, version: 5 } });
  await rt.queue.drain();
  expect((await api.get(url + "/" + again.json().run.id)).json().run.status).toBe("succeeded");
  expect((await api.get(path)).json().contacts[0].sequence[0]).toEqual(message);
  expect(stub).toHaveBeenCalledTimes(1);
});
it("sincroniza solo el hilo correcto, frena la cola, prepara Gmail y valida Calendar y GHL", async () => {
  providers();
  const { path, input, p } = await create(3, "lead@north.example");
  rt.env.autorun = true;
  expect(await call("rocio", "verify", input)).toMatchObject({ ok: true });
  expect(
    (
      await api.post(path + "/contacts/" + p.id, {
        action: "approve",
        version: 2,
        at: new Date().toISOString(),
        permission: true,
        auto: true,
      })
    ).statusCode,
  ).toBe(200);
  expect((await api.post(path + "/settings", { state: "start", version: 2 })).statusCode).toBe(200);
  expect(await dispatch(rt)).toBe(true);
  rt.env.autorun = false;
  const sent = (await api.get(path)).json().contacts[0];
  const live = { ...input, campaignVersion: 3, version: sent.version };
  const fake = googleFor(rt.env).fake!;
  const acceptance = "Me interesa la reunión el lunes a las 11";
  const subject = "Re: " + p.sequence[0].subject;
  const msg = {
    id: "r1",
    threadId: "gtm1",
    subject,
    date: new Date(Date.now() + 60000).toISOString(),
    from: "Persona <" + p.email + ">",
    to: [mailbox],
    cc: [],
    snippet: "",
    body: acceptance + "\n> Si preferís no recibir más mensajes, respondé BAJA.",
  };
  fake.threads.set("gtm1", {
    id: "gtm1",
    owner: mailbox,
    subject,
    snippet: "",
    messages: [{ ...msg, id: "unrelated", from: "else@example.org", body: "BAJA" }, msg],
  });
  expect(await call("lucia", "sync_replies", live)).toMatchObject({ error: { code: "approval_requires_job" } });
  const syncUrl = "/rooms/" + roomId + "/workflows/gtm_sync_replies/runs";
  const started = await api.post(syncUrl, { inputs: live });
  expect(started.statusCode, started.body).toBe(201);
  await rt.queue.drain();
  const runUrl = syncUrl + "/" + started.json().run.id;
  const pending = (await api.get(runUrl)).json().run;
  expect(pending.status).toBe("waiting");
  expect(pending.steps[0].agentId).toBe(actor("lucia").principal.id);
  await api.post("/rooms/" + roomId + "/approvals/" + pending.steps[0].approvalId + "/approve");
  await rt.queue.drain();
  const synced = (await api.get(runUrl)).json().run;
  expect(synced.status, JSON.stringify(synced.error)).toBe("succeeded");
  expect(synced.steps[0].output.data).toMatchObject({ count: 1, stage: "interested" });
  live.version++;
  expect(await approved("lucia", "sync_replies", live)).toMatchObject({ ok: true, data: { count: 0 } });
  expect((await api.get(path)).json().contacts[0].due_at).toBeNull();
  expect(await approved("lucia", "reply_draft", { ...live, body: "¿Te viene bien el lunes?" })).toMatchObject({
    ok: true,
  });
  expect([...fake.drafts.values()].at(-1)).toMatchObject({
    threadId: "gtm1",
    raw: expect.stringContaining("To: " + p.email),
  });
  expect(fake.sent).toHaveLength(0);
  const start = new Date();
  start.setUTCDate(start.getUTCDate() + 8 - start.getUTCDay());
  start.setUTCHours(11, 0, 0, 0);
  const timeZone = "UTC",
    duration = 30;
  const slots = await approved("axel", "slots", { ...live, timeZone, duration, from: start.toISOString() });
  expect(slots).toMatchObject({ ok: true });
  expect(slots.data.slots[0].start).toBe(start.toISOString());
  const book = { ...live, timeZone, duration, start: start.toISOString(), title: "Demo", company: "Norte", acceptance };
  expect(await approved("axel", "book", { ...book, acceptance: "inventada" })).toMatchObject({
    error: { code: "gtm_confirmation" },
  });
  const busy = vi
    .spyOn(fake, "freeBusy")
    .mockResolvedValueOnce({ [mailbox]: [{ start: book.start, end: slots.data.slots[0].end }] });
  expect(await approved("axel", "book", book)).toMatchObject({ error: { code: "gtm_busy" } });
  busy.mockRestore();
  expect(await approved("axel", "book", book)).toMatchObject({ ok: true, data: { stage: "booked" } });
  expect([...fake.events.values()].filter((e) => e.attendees.some((a) => a.email === p.email))).toHaveLength(1);
  expect(await approved("axel", "book", book)).toMatchObject({ error: { code: "gtm_changed" } });
  live.version++;
  await t.db.query(
    "INSERT INTO ghl_connection(org_id,location_id,generation,token_ciphertext) VALUES($1,'fake',$2,'none')",
    [t.seed.orgId, newId()],
  );
  const card = await call("axel", "crm", live);
  expect(card).toMatchObject({ ok: true, data: { status: "pending" } });
  expect(await call("rocio", "crm", live)).toMatchObject({ ok: true, data: (card as any).data });
  expect(await t.db.query("SELECT id FROM ghl_contact_proposal WHERE email=$1", [p.email])).toHaveLength(1);
  expect(
    (
      await api.post(
        path + "/inbound",
        { receipt: "unsubscribe-gtm", email: p.email, kind: "blocked" },
        { authorization: "Bearer " + token },
      )
    ).json().stage,
  ).toBe("blocked");
  expect(await t.db.query("SELECT status FROM ghl_contact_proposal WHERE email=$1", [p.email])).toEqual([
    { status: "cancelled" },
  ]);
  expect(await call("rocio", "crm", { ...live, version: live.version + 1 })).toMatchObject({
    error: { code: "gtm_state" },
  });
});
it("limita el arranque, señala DNS inconcluso y pausa por quejas sin duplicar la baja", async () => {
  const now = new Date();
  expect(dailyCap({ brief: { daily: 50 }, ramp_at: now }, now)).toBe(5);
  expect(dailyCap({ brief: { daily: 8 }, ramp_at: now }, new Date(+now + 86400000))).toBe(8);
  const dns = await inspectDns("example.org", "s", async (name) =>
    name.startsWith("s.") ? [["v=DKIM1; p=abc"]] : name.startsWith("_dmarc") ? [] : [["v=spf1 ", "-all"]],
  );
  expect(dns).toMatchObject({ spf: "present", dmarc: "missing", dkim: "present" });
  const { path, p } = await create(2, "complaint@north.example");
  await t.db.query("UPDATE gtm_campaign SET active=true WHERE id=$1", [p.campaign_id]);
  const data = { receipt: "receipt1", email: p.email, kind: "complaint" };
  const headers = { authorization: "Bearer " + token };
  expect((await api.post(path + "/inbound", data, headers)).json()).toEqual({ stage: "blocked" });
  expect((await api.post(path + "/inbound", data, headers)).json().duplicate).toBe(true);
  expect((await api.get(path)).json().campaign.active).toBe(false);
  expect((await api.post(path + "/import", { sheet: "email,empresa\n" + p.email + ",Norte" })).json().blocked).toBe(1);
});
