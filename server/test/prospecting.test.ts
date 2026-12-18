import { researchBatch } from "../src/modules/prospecting/autopilot.ts";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { createTestContext, type TestContext, type ApiClient } from "./helpers.ts";
import { runtimeOf, type Runtime } from "../src/modules/jobs/runtime.ts";
import { vaultOf } from "../src/modules/vault/module.ts";
import { dispatch } from "../src/modules/prospecting/queue.ts";
import { homepage, publicAddress } from "../src/modules/prospecting/research.ts";
import { preferred, arm, readSheet, classify } from "../src/modules/prospecting/engine.ts";

let t: TestContext, api: ApiClient, base: string, rt: Runtime;
const brief = {
  name: "Formación en ventas",
  offer: "Formamos a tus equipos",
  segment: "Academias",
  persona: "Dirección",
  market: "España",
  cta: "¿Charlamos?",
  daily: 1,
  start: 0,
  end: 24,
  follow: 2,
};
const secret = "x".repeat(42);
beforeAll(async () => {
  t = await createTestContext();
  api = t.as(await t.login("seba"));
  base = "/rooms/" + t.seed.rooms.marketing + "/prospecting";
  rt = runtimeOf(t.app.agora);
  await vaultOf(rt).put(t.db, t.actor("seba"), "gtm.inbound", secret);
});
afterEach(() => {
  vi.unstubAllGlobals();
  rt.env.autorun = false;
});
afterAll(async () => {
  await t.close();
});
async function create() {
  const res = await api.post(base, brief);
  expect(res.statusCode, res.body).toBe(200);
  return base + "/" + res.json().id;
}
async function setup(address: string) {
  const path = await create();
  const data = await api.post(path + "/import", {
    sheet: "email,empresa,cargo,sector,pais,señal\n" + address + ",Norte,Directora,Academias,España,Ampliación",
  });
  expect(data.json().added).toBe(1);
  const p = (await api.get(path)).json().contacts[0];
  return { path, p, url: path + "/contacts/" + p.id };
}
it("solo permite portadas públicas y no confía en IP privadas ni metadatos", () => {
  for (const s of [
    "127.1",
    "http://example.org",
    "https://u:p@site.com",
    "https://site.com:4000",
    "[::1]",
    "localhost",
  ])
    expect(() => homepage(s)).toThrow();
  for (const ip of ["10.0.0.1", "172.31.0.1", "192.168.1.1", "169.254.169.254", "127.0.0.1", "::1", "100.64.1.1"])
    expect(publicAddress(ip)).toBe(false);
  expect(publicAddress("8.8.8.8")).toBe(true);
  expect(homepage("ejemplo.com/ruta?secret=1").href).toBe("https://ejemplo.com/");
});
it("interpreta columnas bilingües, bajas y respuestas negativas", () => {
  expect(readSheet('email;company;job_title\r\nx@a.co;"A; B";CEO')[0]).toMatchObject({ role: "CEO", company: "A; B" });
  expect(classify("No me interesa una reunión")).toBe("lost");
  expect(classify("BAJA por favor")).toBe("blocked");
});
it("aísla la sala y la organización y valida el horario", async () => {
  expect((await t.as(await t.login("ana")).get(base)).statusCode).toBe(404);
  expect((await api.get(base.replace(t.seed.rooms.marketing!, t.seed.rooms.producto!))).statusCode).toBe(404);
  expect((await api.post(base, { ...brief, start: 14, end: 8 })).statusCode).toBe(400);
  const r = await api.post(base + "/research", { site: "", description: "Ofrecemos formación", ai: false });
  expect(r.json().suggestion).toBeNull();
});
it("deduplica, redacta, edita y protege versiones concurrentes", async () => {
  const { path, p, url } = await setup("editor@example.org");
  expect(p.profile.score).toBe(60);
  expect(p.sequence).toHaveLength(3);
  const more = await api.post(path + "/import", { sheet: "email,empresa\nEDITOR@example.org,Norte\nbad,Norte" });
  expect(more.json()).toMatchObject({ invalid: 1, duplicates: 1, added: 0 });
  const body = { action: "edit", version: 1, sequence: p.sequence };
  expect((await api.post(url, body)).statusCode).toBe(200);
  expect((await api.post(url, body)).statusCode).toBe(409);
  expect(
    (
      await api.post(url, {
        action: "approve",
        version: 2,
        permission: false,
        auto: false,
        at: new Date().toISOString(),
      })
    ).statusCode,
  ).toBe(400);
});
it("autentica y deduplica respuestas, y suprime el contacto en otras campañas", async () => {
  const { path, p } = await setup("optout@example.org");
  const other = await setup(p.email);
  const event = { receipt: "one", email: p.email, kind: "message", text: "Quiero darme de baja" };
  expect((await api.post(path + "/inbound", event)).statusCode).toBe(401);
  const send = () => api.post(path + "/inbound", event, { authorization: "Bearer " + secret });
  expect((await send()).json().stage).toBe("blocked");
  expect((await send()).json().duplicate).toBe(true);
  expect((await api.get(other.path)).json().contacts[0].stage).toBe("blocked");
  expect(
    (await api.post((await create()) + "/import", { sheet: "email,empresa\n" + p.email + ",Norte" })).json().blocked,
  ).toBe(1);
});
async function simulated() {
  rt.env.autorun = true;
  const vault = vaultOf(rt);
  await vault.put(t.db, t.actor("seba"), "gtm.hunter", "test");
  await vault.put(
    t.db,
    t.actor("seba"),
    "gtm.brevo",
    JSON.stringify({ apiKey: "test", senderEmail: "a@example.org", senderName: "Equipo" }),
  );
  const stub = vi.fn(async (url: string) => {
    const u = new URL(url);
    if (u.pathname.endsWith("/discover"))
      return Response.json({ data: [{ domain: "north.example", organization: "Norte" }] });
    if (u.pathname.endsWith("/domain-search"))
      return Response.json({ data: { emails: [{ value: "auto@example.org", position: "CEO" }] } });
    if (u.pathname.endsWith("/email-verifier"))
      return Response.json({ data: { email: u.searchParams.get("email"), status: "valid" } });
    if (u.pathname.endsWith("/smtp/email")) return Response.json({ messageId: "test-message" });
    throw Error("Unexpected request");
  });
  vi.stubGlobal("fetch", stub);
  return stub;
}
it("descubre sin inventar verificación ni enviar y exige verificar", async () => {
  const mock = await simulated(),
    path = await create();
  expect((await api.post(path + "/import", { offset: 0 })).json().added).toBe(1);
  const p = (await api.get(path)).json().contacts[0];
  expect(p.profile.verification).toBe("unknown");
  const res = await api.post(path + "/contacts/" + p.id, {
    action: "approve",
    version: 1,
    at: new Date().toISOString(),
    permission: true,
    auto: false,
  });
  expect(res.json().error.code).toBe("gtm_invalid");
  expect(mock).toHaveBeenCalledTimes(2);
});
async function enqueue(address: string) {
  const { path, p, url } = await setup(address);
  expect((await api.post(url, { action: "verify", version: 1 })).statusCode).toBe(200);
  const res = await api.post(url, {
    action: "approve",
    version: 2,
    at: new Date().toISOString(),
    permission: true,
    auto: true,
  });
  expect(res.statusCode, res.body).toBe(200);
  return { path, p, url };
}
it("espera activación, reclama una vez, programa el seguimiento y lo cancela al responder", async () => {
  const mock = await simulated();
  const { path, url } = await enqueue("queue@example.org");
  expect(await dispatch(rt)).toBe(false);
  await api.post(path + "/settings", { state: "start", version: 1 });
  await Promise.all([dispatch(rt), dispatch(rt)]);
  expect(mock.mock.calls.filter(([url]) => url.endsWith("/smtp/email"))).toHaveLength(1);
  const view = (await api.get(path)).json();
  expect(view.contacts[0]).toMatchObject({ stage: "queued", step: 1 });
  expect(view.metrics[0].sent).toBe(1);
  const r = await api.post(url, {
    action: "outcome",
    version: view.contacts[0].version,
    kind: "message",
    text: "¿Precio de la demo?",
  });
  expect(r.json().stage).toBe("interested");
  expect(await dispatch(rt, new Date(Date.now() + 4 * 86400000))).toBe(false);
});
it("no reintenta automáticamente una entrega incierta", async () => {
  const mock = await simulated();
  const { path } = await enqueue("timeout@example.org");
  await api.post(path + "/settings", { state: "start", version: 1 });
  mock.mockRejectedValueOnce(Error("timeout"));
  await dispatch(rt);
  expect((await api.get(path)).json().contacts[0].stage).toBe("unknown");
  expect(await dispatch(rt)).toBe(false);
});
it("limita el piloto automático, deja borradores y respeta pausas", async () => {
  const mock = await simulated(),
    path = await create();
  expect((await api.post(path + "/research-plan", { runs: 8, ai: false, version: 1 })).statusCode).toBe(400);
  expect((await api.post(path + "/research-plan", { runs: 2, ai: false, version: 1 })).statusCode).toBe(200);
  expect(await researchBatch(rt)).toBe(false);
  await api.post(path + "/settings", { state: "start", version: 2 });
  const now = new Date();
  expect(await researchBatch(rt, now)).toBe(true);
  expect(await researchBatch(rt, now)).toBe(false);
  const c = (await api.get(path)).json();
  expect(c.campaign.runs_left).toBe(1);
  expect(c.contacts[0]).toMatchObject({ stage: "draft", profile: { verification: "valid" } });
  expect(mock.mock.calls.filter(([url]) => url.endsWith("/smtp/email"))).toHaveLength(0);
  await api.post(path + "/settings", { state: "pause", version: c.campaign.version });
  expect(await researchBatch(rt, new Date(now.getTime() + 2 * 86400000))).toBe(false);
});
it("respeta el máximo diario y archivar retira los pendientes", async () => {
  const mock = await simulated();
  const { path } = await enqueue("daily-limit@example.org");
  await api.post(path + "/settings", { state: "start", version: 1 });
  await dispatch(rt);
  await t.db.query("UPDATE gtm_contact SET due_at=now() WHERE email='daily-limit@example.org'");
  expect(await dispatch(rt)).toBe(false);
  expect(mock.mock.calls.filter(([url]) => url.endsWith("/smtp/email"))).toHaveLength(1);
  await api.post(path + "/settings", { state: "archive", version: 2 });
  const data = (await api.get(path)).json();
  expect(data.campaign.archived).toBe(true);
  expect(data.contacts[0]).toMatchObject({ stage: "draft", approved_by: null });
});
it("solo prioriza una variante con alcance y diferencia suficientes", () => {
  const results = [
    { variant: "A" as const, reached: 19, positive: 5 },
    { variant: "B" as const, reached: 30, positive: 1 },
  ];
  expect(preferred(results)).toBeNull();
  results[0]!.reached = 20;
  expect(preferred(results)).toBe("A");
  expect([0, 1, 2, 3].map((i) => arm(i, "A"))).toEqual(["A", "A", "A", "B"]);
  results[1]!.positive = 7;
  expect(preferred(results)).toBeNull();
});
it("no permite editar o aprobar un envío activo y registra el actor de la aprobación", async () => {
  await simulated();
  const { path, url } = await enqueue("protected@example.org");
  const p = (await api.get(path)).json().contacts[0];
  const edit = await api.post(url, { action: "edit", version: p.version, sequence: p.sequence });
  expect(edit.statusCode).toBe(409);
  expect((await api.get(url + "/history")).json().events[0]).toMatchObject({
    kind: "approved",
    actor_id: t.seed.users.seba,
  });
  expect((await api.post(url, { action: "cancel", version: p.version })).statusCode).toBe(200);
  expect((await api.get(path)).json().contacts[0].stage).toBe("draft");
});
it("no envía si cambia el remitente aprobado", async () => {
  const stub = await simulated();
  const { path } = await enqueue("sender@example.org");
  await vaultOf(rt).put(
    t.db,
    t.actor("seba"),
    "gtm.brevo",
    JSON.stringify({ senderEmail: "other@example.org", senderName: "Test", apiKey: "test" }),
  );
  await api.post(path + "/settings", { state: "start", version: 1 });
  await dispatch(rt);
  expect(stub.mock.calls.filter(([url]) => url.endsWith("/smtp/email"))).toHaveLength(0);
  expect((await api.get(path)).json().contacts[0].stage).toBe("failed");
});
it("valida las hipótesis del modelo y conserva el modo manual si falla", async () => {
  const gateway = await import("../src/modules/llm/gateway.ts");
  const original = rt.env.defaultModel;
  const model = vi.spyOn(gateway, "complete");
  rt.env.defaultModel = "openai/gpt-4.1-mini";
  const request = () => api.post(base + "/research", { site: "", description: "Consultoría educativa", ai: true });
  try {
    const suggestion = {
      name: "Educación",
      offer: "Ofrecemos formación.",
      cta: "¿Charlamos?",
      targets: [{ segment: "Escuelas", persona: "Dirección", pain: "Admisiones" }],
    };
    model.mockResolvedValueOnce({ response: { text: JSON.stringify(suggestion) } } as Awaited<
      ReturnType<typeof gateway.complete>
    >);
    expect((await request()).json().suggestion).toEqual(suggestion);
    expect(model.mock.calls[0]?.[1].forcePseudonymization).toBe(true);
    model.mockResolvedValueOnce({ response: { text: "{}" } } as Awaited<ReturnType<typeof gateway.complete>>);
    const fallback = (await request()).json();
    expect(fallback.suggestion).toBeNull();
    expect(fallback.warning).toContain("modelo");
  } finally {
    model.mockRestore();
    rt.env.defaultModel = original;
  }
});
