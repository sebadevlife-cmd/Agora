import { Writable } from "node:stream";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.ts";
import type { FakeGoogle } from "../src/integrations/google/mock.ts";
import { googleFor } from "../src/integrations/google/integration.ts";
import { csvSections, markdownSections } from "../src/integrations/google/extract.ts";
import { defaultTarget, renderSheetCsv } from "../src/integrations/google/exporter.ts";
import { summarizeTranscript } from "../src/integrations/google/summary.ts";
import { loadConfig } from "../src/lib/config.ts";
import { createPgDb, createPgliteDb, type Db } from "../src/lib/db.ts";
import { migrate } from "../src/lib/migrate.ts";
import { buildContext } from "../src/modules/agents/context.ts";
import { Pseudonymizer } from "../src/modules/agents/pii.ts";
import { runtimeOf, type Runtime } from "../src/modules/jobs/runtime.ts";
import { executeTool } from "../src/modules/tools/service.ts";
import { registerJobHandler } from "../src/modules/jobs/queue.ts";
import { seedDemo, type SeedResult } from "../src/seed/demo.ts";
import { TEST_PASSWORD } from "./helpers.ts";

/** Cliente que además guarda cada respuesta, para verificar que ningún token se filtre por la API. */
interface Client {
  get(url: string): Promise<LightMyRequestResponse>;
  post(url: string, payload?: unknown, headers?: Record<string, string>): Promise<LightMyRequestResponse>;
  put(url: string, payload?: unknown): Promise<LightMyRequestResponse>;
  delete(url: string): Promise<LightMyRequestResponse>;
}

const responses: string[] = [];
const logs: string[] = [];
let app: FastifyInstance;
let db: Db;
let seed: SeedResult;
let rt: Runtime;
let fake: FakeGoogle;
let seba: Client;
let julia: Client;
let vale: Client;
let ana: Client;
let producto: string;
let forma: string;

const record = async (promise: Promise<LightMyRequestResponse>) => {
  const res = await promise;
  responses.push(`${JSON.stringify(res.headers)}\n${res.body}`);
  return res;
};

function clientFor(cookie: string): Client {
  const send = (method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: unknown, headers: Record<string, string> = {}) =>
    record(app.inject({ method, url: url.startsWith("/api/") ? url : `/api/v1${url}`, headers: { cookie, ...headers }, ...(payload === undefined ? {} : { payload: payload as object }) }));
  return {
    get: (url) => send("GET", url),
    post: (url, payload = {}, headers = {}) => send("POST", url, payload, headers),
    put: (url, payload = {}) => send("PUT", url, payload),
    delete: (url) => send("DELETE", url)
  };
}

async function login(who: string): Promise<Client> {
  const res = await app.inject({ method: "POST", url: "/api/v1/auth/dev-login", payload: { email: seed.emails[who] } });
  const cookie = res.cookies.find((c) => c.name === "agora_session");
  if (!cookie) throw new Error(`No se pudo iniciar sesión como ${who}`);
  return clientFor(`agora_session=${cookie.value}`);
}

const human = (who: string) => ({ orgId: who === "ana" ? seed.otherOrgId : seed.orgId, principal: { type: "human" as const, id: seed.users[who]! } });
const agent = (who: string) => ({ orgId: seed.orgId, principal: { type: "agent" as const, id: seed.agents[who]! } });

/** Recorre el flujo OAuth completo contra el Google falso: start -> consentimiento -> callback. */
async function connect(client: Client, features: string, redirect = "/salas") {
  const start = await client.get(`/integrations/google/oauth/start?features=${features}&redirect=${encodeURIComponent(redirect)}`);
  expect(start.statusCode).toBe(302);
  const consent = await record(app.inject({ method: "GET", url: start.headers.location as string }));
  expect(consent.statusCode).toBe(302);
  const back = new URL(consent.headers.location as string);
  const callback = await client.get(`${back.pathname}${back.search}`);
  return { start, back, callback };
}

const events = async (type: string, roomId?: string) =>
  db.query<{ payload: any }>(`SELECT payload FROM event_outbox WHERE type = $1 ${roomId ? "AND room_id = $2" : ""} ORDER BY id`, roomId ? [type, roomId] : [type]);

async function jobOf(kind: string) {
  const [row] = await db.query<{ id: string; status: string; result: any; agent_id: string | null }>("SELECT * FROM job WHERE kind = $1 ORDER BY created_at DESC LIMIT 1", [kind]);
  return row!;
}

beforeAll(async () => {
  const url = process.env.TEST_DATABASE_URL;
  db = url ? createPgDb(url) : await createPgliteDb("memory://");
  if (url) await db.exec("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await migrate(db);
  const seeded = await seedDemo(db, { password: TEST_PASSWORD, samples: true });
  if (!seeded.created) throw new Error("La base de prueba no estaba vacía.");
  seed = seeded;
  const config = loadConfig({ NODE_ENV: "test" }, { pgliteDir: "memory://", outboxPollMs: 50, sseHeartbeatMs: 60_000 });
  const stream = new Writable({ write(chunk, _encoding, done) { logs.push(String(chunk)); done(); } });
  app = await buildApp({ config, db, logger: { level: "trace", stream } });
  await app.ready();
  rt = runtimeOf(app.agora);
  fake = googleFor(rt.env).fake!;
  seba = await login("seba");
  julia = await login("julia");
  vale = await login("vale");
  ana = await login("ana");
  producto = seed.rooms.producto!;
  forma = seed.rooms.forma!;
});
afterAll(async () => {
  await app.close();
  await db.close();
});

describe("conexión OAuth con PKCE", () => {
  it("sin conexión el estado lo dice y no hay Google real involucrado", async () => {
    const res = await seba.get("/integrations/google/status");
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ mode: "mock", configured: true, me: null, serviceAccount: null, connections: [] });
  });

  it("start guarda un state de un solo uso con el verificador sellado y redirige con el challenge S256", async () => {
    const start = await seba.get("/integrations/google/oauth/start?features=drive_read&format=json");
    expect(start.statusCode).toBe(200);
    const url = new URL(start.json().authorizeUrl, "http://x");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("scope")).toContain("https://www.googleapis.com/auth/drive.readonly");
    expect(url.searchParams.get("scope")).not.toContain("gmail");
    const state = url.searchParams.get("state")!;
    const [row] = await db.query<{ state_hash: string; verifier_sealed: string }>("SELECT state_hash, verifier_sealed FROM google_oauth_state ORDER BY created_at DESC LIMIT 1");
    expect(row!.state_hash).not.toBe(state);
    expect(row!.verifier_sealed).toMatch(/^v1:/);
    expect(row!.verifier_sealed).not.toContain(url.searchParams.get("code_challenge")!);
  });

  it("rechaza state inventado, ajeno, reutilizado o vencido", async () => {
    expect((await seba.get("/integrations/google/oauth/callback?state=inventado&code=x")).json().error.code).toBe("invalid_oauth_state");

    const start = await seba.get("/integrations/google/oauth/start?features=drive_read");
    const consent = await app.inject({ method: "GET", url: start.headers.location as string });
    const back = new URL(consent.headers.location as string);
    // Otra persona (aunque tenga sesión) no puede completar el state de Seba.
    const stolen = await julia.get(`${back.pathname}${back.search}`);
    expect(stolen.statusCode).toBe(400);
    expect(stolen.json().error.code).toBe("invalid_oauth_state");
    // Su dueño sí lo completa, y una sola vez.
    expect((await seba.get(`${back.pathname}${back.search}`)).headers.location).toBe("/?google=connected");
    expect((await seba.get(`${back.pathname}${back.search}`)).json().error.code).toBe("invalid_oauth_state");

    const again = await seba.get("/integrations/google/oauth/start?features=drive_read");
    const state = new URL(again.headers.location as string, "http://x").searchParams.get("state")!;
    await db.query("UPDATE google_oauth_state SET expires_at = now() - interval '1 minute' WHERE used_at IS NULL");
    expect((await seba.get(`/integrations/google/oauth/callback?state=${state}&code=x`)).json().error.code).toBe("invalid_oauth_state");
  });

  it("Google rechaza un código canjeado con un verificador PKCE incorrecto", async () => {
    const code = fake.consent({ email: "seba@estudionorte.test", scopes: ["openid"], challenge: "challenge-que-no-coincide", redirectUri: "http://127.0.0.1:4300/cb" });
    await expect(fake.exchangeCode({ code, codeVerifier: "otro-verificador", redirectUri: "http://127.0.0.1:4300/cb" })).rejects.toMatchObject({ code: "google_invalid_grant" });
  });

  it("conecta, guarda el refresh token cifrado en la bóveda y suma permisos de a poco", async () => {
    const { callback } = await connect(seba, "drive_read", "/salas?tab=drive");
    expect(callback.statusCode).toBe(302);
    expect(callback.headers.location).toBe("/salas?tab=drive&google=connected");
    const status = (await seba.get("/integrations/google/status")).json();
    expect(status.me).toMatchObject({ kind: "oauth_user", email: "seba@estudionorte.test", status: "active", features: ["drive_read"] });

    const [conn] = await db.query<{ secret_name: string }>("SELECT secret_name FROM google_connection WHERE user_id = $1", [seed.users.seba]);
    const [secret] = await db.query<{ ciphertext: string }>("SELECT ciphertext FROM vault_secret WHERE name = $1", [conn!.secret_name]);
    expect(secret!.ciphertext).toMatch(/^v1:/);
    for (const token of fake.issuedTokens) expect(secret!.ciphertext).not.toContain(token);

    await connect(seba, "drive_write,gmail_read,gmail_compose,gmail_send,calendar_read,calendar_write,meet_read,contacts_read");
    const after = (await seba.get("/integrations/google/status")).json().me;
    expect(after.features).toEqual(expect.arrayContaining(["drive_read", "drive_write", "gmail_read", "gmail_send", "calendar_write", "meet_read", "contacts_read"]));
    expect(await events("google.connected")).toHaveLength(3);
  });
});

describe("Drive vinculado: indexación y búsqueda con citas", () => {
  let linkId: string;

  it("pide conectar con el permiso que falta antes de vincular", async () => {
    const res = await julia.post(`/rooms/${producto}/google/links`, { url: "https://drive.google.com/drive/folders/fld_producto" });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatchObject({ code: "google_not_connected", details: { features: ["drive_read"], connectUrl: expect.stringContaining("drive_read") } });
  });

  it("vincula una carpeta, la recorre con subcarpetas e indexa Docs, Sheets, Slides, PDF y texto", async () => {
    const res = await seba.post(`/rooms/${producto}/google/links`, { url: "https://drive.google.com/drive/folders/fld_producto" });
    expect(res.statusCode).toBe(201);
    expect(res.json().link).toMatchObject({ kind: "folder", googleId: "fld_producto", name: "Producto · Investigación", status: "pending" });
    linkId = res.json().link.id;
    expect((await seba.post(`/rooms/${producto}/google/links`, { googleId: "fld_producto" })).statusCode).toBe(409);
    await rt.queue.drain();

    const detail = (await julia.get(`/rooms/${producto}/google/links/${linkId}`)).json();
    expect(detail.link).toMatchObject({ status: "ready", itemCount: 6 });
    const byName = Object.fromEntries(detail.items.map((item: any) => [item.name, item]));
    expect(byName["Entrevistas con clientes"]).toMatchObject({ indexStatus: "indexed", revisionId: "1" });
    expect(byName["Contrato marco.pdf"].indexStatus).toBe("indexed");
    expect(byName["Notas viejas"].indexStatus).toBe("indexed");
    expect(byName.Archivo.indexStatus).toBe("folder");

    expect(await events("google.link_added", producto)).toHaveLength(1);
    expect((await events("google.file_indexed", producto)).length).toBe(6);
    const [finished] = await events("google.sync_finished", producto);
    expect(finished!.payload).toMatchObject({ source: "sync", indexed: 7, removed: 0 });
    // Ningún tmp de conversión quedó en el Drive falso.
    expect([...fake.files.keys()].some((id) => id.startsWith("tmp_"))).toBe(false);
  });

  it("devuelve fragmentos con documento, revisión, ancla y enlace", async () => {
    const res = await julia.get(`/rooms/${producto}/google/search?q=${encodeURIComponent("alta onboarding")}`);
    expect(res.statusCode).toBe(200);
    const [top] = res.json().results;
    expect(top).toMatchObject({
      n: 1, name: "Entrevistas con clientes", googleFileId: "doc_entrevistas", revisionId: "1",
      anchor: { heading: "Onboarding", path: ["Hallazgos de entrevistas", "Onboarding"] },
      anchorLabel: "Hallazgos de entrevistas › Onboarding",
      url: "https://docs.google.com/document/d/doc_entrevistas/edit"
    });
    expect(top.snippet).toContain("El alta tarda demasiado");

    const pdf = (await julia.get(`/rooms/${producto}/google/search?q=confidencialidad`)).json().results[0];
    expect(pdf).toMatchObject({ name: "Contrato marco.pdf", anchor: { page: 2 }, anchorLabel: "página 2" });
    const slide = (await julia.get(`/rooms/${producto}/google/search?q=${encodeURIComponent("solución memoria")}`)).json().results[0];
    expect(slide).toMatchObject({ name: "Propuesta de valor", anchor: { slide: 3, objectId: "p3" }, url: expect.stringContaining("#slide=id.p3") });
    const sheet = (await julia.get(`/rooms/${producto}/google/search?q=activados`)).json().results[0];
    expect(sheet).toMatchObject({ name: "Métricas de activación", anchor: { sheet: "Hoja 1", rows: "2-4" } });
  });

  it("los agentes lo ven como tool de búsqueda y como contexto citado", async () => {
    const result = await executeTool(rt, { toolId: "google_drive.search", args: { query: "precios plan mensual" }, actor: agent("teo"), roomId: producto });
    expect(result.ok).toBe(true);
    const data = (result as { data: any }).data;
    expect(data.results[0]).toMatchObject({ name: "Entrevistas con clientes", anchor: { heading: "Precios" } });
    expect(data.citations).toContain("[1] «Entrevistas con clientes» (Hallazgos de entrevistas › Precios)");

    const [room] = await db.query<any>("SELECT * FROM room WHERE id = $1", [producto]);
    const sections = await buildContext({
      db, actor: agent("teo"), room, role: "agent", agent: { id: seed.agents.teo!, name: "Teo", role: "Tecnología", slug: "teo" },
      config: { knowledge: [], memory: { preferences: [] } } as any, instruction: "¿Qué dijeron los clientes del onboarding?", sourceMessage: null
    });
    const google = sections.find((section) => section.key === "google_drive");
    expect(google?.content).toContain("Entrevistas con clientes");
    expect(google?.content).toContain("https://docs.google.com/document/d/doc_entrevistas/edit");
  });

  it("la instantánea de la sala incluye los vínculos", async () => {
    const snapshot = (await julia.get(`/rooms/${producto}/snapshot`)).json().snapshot;
    expect(snapshot.google.links).toEqual([expect.objectContaining({ id: linkId, status: "ready" })]);
  });
});

describe("aislamiento de permisos", () => {
  it("otra sala, otra organización o quien no es miembro no ve lo vinculado", async () => {
    expect((await seba.get(`/rooms/${forma}/google/search?q=onboarding`)).json().results).toEqual([]);
    expect((await vale.get(`/rooms/${producto}/google/search?q=onboarding`)).statusCode).toBe(404);
    expect((await vale.get(`/rooms/${producto}/google/links`)).statusCode).toBe(404);
    expect((await ana.get(`/rooms/${producto}/google/search?q=onboarding`)).statusCode).toBe(404);
    const other = await executeTool(rt, { toolId: "google_drive.search", args: { query: "onboarding" }, actor: agent("nico"), roomId: forma });
    expect((other as { data: any }).data.results).toEqual([]);
  });

  it("sólo se vincula e indexa lo que la persona que conecta puede ver", async () => {
    await connect(julia, "drive_read");
    const res = await julia.post(`/rooms/${producto}/google/links`, { url: "https://drive.google.com/drive/folders/fld_finanzas" });
    expect(res.statusCode).toBe(404);
    // Un viewer no puede vincular.
    expect((await vale.post(`/rooms/${producto}/google/links`, { googleId: "fld_producto" })).statusCode).toBe(404);

    await connect(ana, "drive_read");
    const taller = await ana.post(`/rooms/${seed.rooms.operaciones}/google/links`, { googleId: "fld_taller" });
    expect(taller.statusCode).toBe(201);
    await rt.queue.drain();
    expect((await ana.get(`/rooms/${seed.rooms.operaciones}/google/search?q=turnos`)).json().results).toHaveLength(1);
    expect((await seba.get(`/rooms/${producto}/google/search?q=turnos`)).json().results).toEqual([]);
    expect((await seba.get(`/rooms/${seed.rooms.operaciones}/google/links/${taller.json().link.id}`)).statusCode).toBe(404);
    expect((await seba.delete(`/rooms/${producto}/google/links/${taller.json().link.id}`)).statusCode).toBe(404);
  });

  it("vincula una unidad compartida a la que la persona pertenece", async () => {
    const res = await julia.post(`/rooms/${forma}/google/links`, { googleId: "sd_estudio" });
    expect(res.statusCode).toBe(201);
    expect(res.json().link).toMatchObject({ kind: "shared_drive", name: "Estudio Norte" });
    await rt.queue.drain();
    expect((await julia.get(`/rooms/${forma}/google/search?q=cobalto`)).json().results[0]).toMatchObject({ name: "Manual de marca", anchor: { heading: "Color" } });
  });
});

describe("actualización incremental con la Changes API", () => {
  async function pollChanges(who: string) {
    const [state] = await db.query<{ connection_id: string; acting_user_id: string }>(
      "SELECT connection_id, acting_user_id FROM google_sync_state WHERE acting_user_id = $1", [seed.users[who]]
    );
    await rt.queue.enqueue({ orgId: seed.orgId, kind: "google.drive_changes", idempotencyKey: `test:${Date.now()}:${Math.random()}`, payload: { connectionId: state!.connection_id, actingUserId: state!.acting_user_id } });
    await rt.queue.drain();
  }

  it("reindexa lo que cambió en Google", async () => {
    fake.editContent("doc_entrevistas", "# Hallazgos de entrevistas\n\n## Onboarding\n\nAhora el alta se completa en minutos gracias al asistente guiado.");
    await pollChanges("seba");
    const [hit] = (await julia.get(`/rooms/${producto}/google/search?q=asistente`)).json().results;
    expect(hit).toMatchObject({ name: "Entrevistas con clientes", revisionId: "2" });
    expect((await julia.get(`/rooms/${producto}/google/search?q=permanencia`)).json().results).toEqual([]);
  });

  it("saca del índice un archivo que dejaron de compartir con quien lo vinculó", async () => {
    const link = await julia.post(`/rooms/${forma}/google/links`, { googleId: "fld_producto" });
    expect(link.statusCode).toBe(201);
    await rt.queue.drain();
    expect((await julia.get(`/rooms/${forma}/google/search?q=activados`)).json().results).toHaveLength(1);
    // Con sólo lectura no se puede convertir el PDF: queda marcado, no roto.
    const items = (await julia.get(`/rooms/${forma}/google/links/${link.json().link.id}`)).json().items;
    expect(items.find((item: any) => item.name === "Contrato marco.pdf")).toMatchObject({ indexStatus: "unsupported", indexError: expect.stringContaining("drive_write") });

    fake.unshare("fld_producto", "julia@estudionorte.test");
    await pollChanges("julia");
    expect((await julia.get(`/rooms/${forma}/google/search?q=activados`)).json().results).toEqual([]);
    const detail = (await julia.get(`/rooms/${forma}/google/links/${link.json().link.id}`)).json();
    expect(detail.link).toMatchObject({ status: "error", lastError: expect.stringContaining("Ya no hay acceso") });
    expect(detail.items).toEqual([]);
    expect((await events("google.file_removed", forma)).length + (await events("google.sync_finished", forma)).filter((e) => e.payload.removed > 0).length).toBeGreaterThan(0);
    // La sala de Seba (que sigue teniendo acceso) no pierde nada.
    expect((await seba.get(`/rooms/${producto}/google/search?q=confidencialidad`)).json().results).toHaveLength(1);
  });

  it("la papelera saca el archivo y refrescar a mano lo confirma", async () => {
    fake.trash("txt_notas");
    await pollChanges("seba");
    expect((await seba.get(`/rooms/${producto}/google/search?q=recordatorio`)).json().results).toEqual([]);
    const [link] = (await seba.get(`/rooms/${producto}/google/links`)).json().links;
    const refresh = await seba.post(`/rooms/${producto}/google/links/${link.id}/refresh`);
    expect(refresh.statusCode).toBe(202);
    await rt.queue.drain();
    expect((await seba.get(`/rooms/${producto}/google/links/${link.id}`)).json().link).toMatchObject({ status: "ready", itemCount: 5 });
  });

  it("las notificaciones push sólo se aceptan con canal y token válidos", async () => {
    const before = (await db.query("SELECT 1 FROM job WHERE kind = 'google.drive_changes'")).length;
    const res = await app.inject({ method: "POST", url: "/api/v1/integrations/google/webhooks/drive", headers: { "x-goog-channel-id": "00000000-0000-7000-8000-000000000000", "x-goog-channel-token": "x" } });
    expect(res.statusCode).toBe(204);
    expect((await db.query("SELECT 1 FROM job WHERE kind = 'google.drive_changes'")).length).toBe(before);
  });
});

describe("exportar piezas con aprobación", () => {
  it("crea el Google Doc sólo después de la aprobación y actualiza el mismo archivo al reexportar", async () => {
    const artifactId = seed.artifacts.producto!;
    const exportsBefore = [...fake.files.values()].filter((f) => f.appProperties.agoraExport).length;
    const res = await seba.post(`/rooms/${producto}/artifacts/${artifactId}/google-export`, {}, { "idempotency-key": "exp-1" });
    expect(res.statusCode).toBe(202);
    await rt.queue.drain();
    expect((await rt.queue.get(res.json().jobId))!.status).toBe("waiting");
    expect([...fake.files.values()].filter((f) => f.appProperties.agoraExport).length).toBe(exportsBefore);

    const [approval] = (await julia.get(`/rooms/${producto}/approvals?status=pending`)).json().approvals;
    expect(approval).toMatchObject({ toolId: "google_docs.export_artifact", risk: "external", requestedBy: { type: "human", id: seed.users.seba } });
    expect((await julia.post(`/rooms/${producto}/approvals/${approval.id}/approve`)).statusCode).toBe(200);
    await rt.queue.drain();
    const job = (await rt.queue.get(res.json().jobId))!;
    expect(job.status).toBe("succeeded");
    expect(job.result).toMatchObject({ ok: true, data: { updated: false, export: { target: "docs", artifactId } } });
    const googleId = (job.result as any).data.export.googleFileId as string;
    const doc = fake.files.get(googleId)!;
    expect(doc.mimeType).toBe("application/vnd.google-apps.document");
    expect(doc.content).toContain("Próximo ciclo de producto");
    expect(doc.content).toContain("- Prototipar el recorrido de alta.");
    expect((await events("google.export_finished", producto))[0]!.payload.export).toMatchObject({ googleFileId: googleId, target: "docs" });
    expect((await seba.get(`/rooms/${producto}/google/exports`)).json().exports).toEqual([expect.objectContaining({ googleFileId: googleId, title: "Hoja de ruta" })]);

    const again = await seba.post(`/rooms/${producto}/artifacts/${artifactId}/google-export`, {}, { "idempotency-key": "exp-2" });
    await rt.queue.drain();
    const [second] = (await seba.get(`/rooms/${producto}/approvals?status=pending`)).json().approvals;
    await seba.post(`/rooms/${producto}/approvals/${second.id}/approve`);
    await rt.queue.drain();
    expect((await rt.queue.get(again.json().jobId))!.result).toMatchObject({ ok: true, data: { updated: true, export: { googleFileId: googleId } } });
    expect(fake.files.get(googleId)!.version).toBe(2);
  });

  it("si la rechazan no se crea nada; otra organización no puede exportar", async () => {
    const before = fake.files.size;
    const res = await seba.post(`/rooms/${producto}/artifacts/${seed.artifacts.producto}/google-export`, { target: "sheets" }, { "idempotency-key": "exp-3" });
    await rt.queue.drain();
    const [approval] = (await seba.get(`/rooms/${producto}/approvals?status=pending`)).json().approvals;
    await seba.post(`/rooms/${producto}/approvals/${approval.id}/reject`, { reason: "Todavía no" });
    await rt.queue.drain();
    expect((await rt.queue.get(res.json().jobId))!.result).toMatchObject({ ok: false, error: { code: "approval_rejected" } });
    expect(fake.files.size).toBe(before);
    expect((await ana.post(`/rooms/${producto}/artifacts/${seed.artifacts.producto}/google-export`, {})).statusCode).toBe(404);
  });

  it("elige Docs, Slides o Sheets según el tipo de pieza y arma CSV seguro", () => {
    expect(defaultTarget("document")).toBe("docs");
    expect(defaultTarget("plan")).toBe("docs");
    expect(defaultTarget("deck")).toBe("slides");
    expect(defaultTarget("budget")).toBe("sheets");
    expect(defaultTarget("kpi_report")).toBe("sheets");
    const csv = renderSheetCsv({ title: "Presupuesto" }, { content: { lines: [{ concepto: "=HYPERLINK(\"x\")", importe: 1200 }, { concepto: "Diseño, web", importe: -300 }] } });
    expect(csv).toBe("concepto,importe\n\"'=HYPERLINK(\"\"x\"\")\",1200\n\"Diseño, web\",-300");
    expect(csvSections("a,b\n1,2", "Hoja 1")[0]).toMatchObject({ anchor: { sheet: "Hoja 1", rows: "2-2" } });
    expect(markdownSections("# A\n\ntexto\n\n## B\n\nmás").map((s) => s.label)).toEqual(["A", "A › B"]);
  });
});

describe("Gmail", () => {
  registerJobHandler("test.google_tool", {
    run: (ctx) => executeTool(ctx.runtime, {
      toolId: String(ctx.job.payload.toolId), args: ctx.job.payload.args, actor: agent("teo"), roomId: ctx.job.room_id!, job: ctx, stepKey: "t"
    })
  });

  it("viene deshabilitado y el owner lo habilita", async () => {
    const off = await executeTool(rt, { toolId: "gmail.search_threads", args: { query: "Forma" }, actor: human("seba"), roomId: producto });
    expect(off).toMatchObject({ ok: false, error: { code: "tool_disabled" } });
    for (const tool of ["gmail.search_threads", "gmail.read_thread", "gmail.create_draft", "gmail.send"]) {
      expect((await seba.put(`/rooms/${producto}/tools/${tool}`, { enabled: true })).statusCode).toBe(200);
    }
  });

  it("un agente lee en nombre de quien le encargó el trabajo y los datos personales se seudonimizan", async () => {
    const orphan = await executeTool(rt, { toolId: "gmail.read_thread", args: { threadId: "thr_forma" }, actor: agent("teo"), roomId: producto });
    expect(orphan).toMatchObject({ ok: false, error: { code: "google_delegate_missing" } });

    const { job } = await rt.queue.enqueue({
      orgId: seed.orgId, roomId: producto, kind: "test.google_tool", idempotencyKey: "gmail-read-1",
      payload: { toolId: "gmail.read_thread", args: { threadId: "thr_forma" } }, createdBy: { type: "human", id: seed.users.seba! }
    });
    await rt.queue.drain();
    const result = (await rt.queue.get(job.id))!.result as any;
    expect(result).toMatchObject({ ok: true, data: { thread: { subject: "Propuesta para Forma" } } });
    expect(result.data.thread.messages[0].body).toContain("+34 612 345 678");

    // Lo que viaja a un modelo externo pasa por el seudonimizador del runtime.
    const outgoing = JSON.stringify(new Pseudonymizer().pseudonymizeDeep(result));
    expect(outgoing).not.toContain("marta.ruiz@acme.test");
    expect(outgoing).not.toContain("612 345 678");
    expect(outgoing).toContain("⟦EMAIL_1⟧");
  });

  it("enviar requiere aprobación: fuera de un trabajo no corre y, pendiente, no sale nada", async () => {
    const args = { to: ["marta.ruiz@acme.test"], subject: "Propuesta de Forma", body: "Hola Marta, te adjuntamos la propuesta." };
    const direct = await executeTool(rt, { toolId: "gmail.send", args, actor: human("seba"), roomId: producto });
    expect(direct).toMatchObject({ ok: false, error: { code: "approval_requires_job" } });

    const { job } = await rt.queue.enqueue({
      orgId: seed.orgId, roomId: producto, kind: "test.google_tool", idempotencyKey: "gmail-send-1",
      payload: { toolId: "gmail.send", args }, createdBy: { type: "human", id: seed.users.seba! }
    });
    await rt.queue.drain();
    expect((await rt.queue.get(job.id))!.status).toBe("waiting");
    expect(fake.sent).toEqual([]);
    const [approval] = (await seba.get(`/rooms/${producto}/approvals?status=pending`)).json().approvals;
    expect(approval).toMatchObject({ toolId: "gmail.send", risk: "publish" });
    await julia.post(`/rooms/${producto}/approvals/${approval.id}/approve`);
    await rt.queue.drain();
    expect((await rt.queue.get(job.id))!.result).toMatchObject({ ok: true });
    expect(fake.sent).toHaveLength(1);
    expect(fake.sent[0]!.owner).toBe("seba@estudionorte.test");
    expect(fake.sent[0]!.raw).toContain("To: marta.ruiz@acme.test");
    // Reintentar el mismo trabajo no reenvía.
    await rt.queue.enqueue({ orgId: seed.orgId, roomId: producto, kind: "test.google_tool", idempotencyKey: "gmail-send-1", payload: {} });
    await rt.queue.drain();
    expect(fake.sent).toHaveLength(1);
  });

  it("crear un borrador no requiere aprobación ni envía", async () => {
    const draft = await executeTool(rt, { toolId: "gmail.create_draft", args: { to: ["marta.ruiz@acme.test"], subject: "Borrador", body: "Texto" }, actor: human("seba"), roomId: producto });
    expect(draft).toMatchObject({ ok: true, data: { draftId: expect.any(String) } });
    expect(fake.drafts.size).toBe(1);
    expect(fake.sent).toHaveLength(1);
  });
});

describe("Calendar, contactos y Meet", () => {
  it("busca huecos libres para las personas de la sala", async () => {
    const from = new Date();
    from.setUTCHours(0, 0, 0, 0);
    from.setUTCDate(from.getUTCDate() + 1);
    const result = await executeTool(rt, {
      toolId: "google_calendar.find_free_slots",
      args: { durationMinutes: 60, from: from.toISOString(), to: new Date(from.getTime() + 86_400_000).toISOString(), timeZone: "UTC" },
      actor: human("seba"), roomId: producto
    });
    expect(result.ok).toBe(true);
    const data = (result as { data: any }).data;
    expect(data.attendees).toEqual(["julia@estudionorte.test", "seba@estudionorte.test"]);
    // Mañana: Seba y Julia ocupados 9-10 (planificación) y Julia 14-15.
    const day = from.getUTCDay();
    if (day !== 0 && day !== 6) {
      expect(data.slots[0].start).toBe(new Date(from.getTime() + 10 * 3_600_000).toISOString());
      expect(data.slots.some((slot: any) => slot.start <= new Date(from.getTime() + 14 * 3_600_000).toISOString() && slot.end > new Date(from.getTime() + 14 * 3_600_000).toISOString())).toBe(false);
    }
  });

  it("crea el evento con Meet y el enlace a la sala sólo tras aprobar", async () => {
    const { job } = await rt.queue.enqueue({
      orgId: seed.orgId, roomId: producto, kind: "test.google_tool", idempotencyKey: "cal-1",
      payload: { toolId: "google_calendar.create_event", args: { title: "Revisión de onboarding", start: new Date(Date.now() + 2 * 86_400_000).toISOString(), durationMinutes: 45 } },
      createdBy: { type: "human", id: seed.users.seba! }
    });
    await rt.queue.drain();
    const eventsBefore = fake.events.size;
    const [approval] = (await seba.get(`/rooms/${producto}/approvals?status=pending`)).json().approvals;
    expect(approval.toolId).toBe("google_calendar.create_event");
    await julia.post(`/rooms/${producto}/approvals/${approval.id}/approve`);
    await rt.queue.drain();
    const result = (await rt.queue.get(job.id))!.result as any;
    expect(result).toMatchObject({ ok: true, data: { meetUrl: expect.stringMatching(/^https:\/\/meet\.google\.com\//), attendees: ["julia@estudionorte.test"] } });
    expect(fake.events.size).toBe(eventsBefore + 1);
    expect(fake.events.get(result.data.eventId)!.description).toContain(`/?room=${producto}`);
    expect((await seba.get(`/rooms/${producto}/google/meetings`)).json().meetings[0]).toMatchObject({ title: "Revisión de onboarding", status: "scheduled" });
  });

  it("resuelve personas desde contactos y directorio", async () => {
    const result = await executeTool(rt, { toolId: "google_contacts.search", args: { query: "marta" }, actor: human("seba"), roomId: producto });
    expect((result as { data: any }).data.people).toEqual([expect.objectContaining({ email: "marta.ruiz@acme.test", source: "contact" })]);
  });

  it("importa la transcripción a Drive, encola el resumen y el agente publica acta y mensaje", async () => {
    const res = await seba.post(`/rooms/${producto}/google/meetings/import`, { meetingCode: "abc-defg-hij", title: "Revisión de onboarding" });
    expect(res.statusCode).toBe(202);
    expect(await rt.queue.processNext({ jobId: res.json().jobId })).toBe(true);
    const imported = (await rt.queue.get(res.json().jobId))!;
    expect(imported.status).toBe("succeeded");
    const summaryJob = await jobOf("google.meet_summary");
    expect(summaryJob).toMatchObject({ status: "queued", agent_id: seed.agents.teo });
    expect((imported.result as any).summaryJobId).toBe(summaryJob.id);

    const files = (await seba.get(`/rooms/${producto}/drive/files?folder=Reuniones`)).json().files;
    expect(files).toEqual([expect.objectContaining({ mime: "text/markdown", name: expect.stringContaining("Transcripción - Revisión de onboarding") })]);

    await rt.queue.drain();
    const done = (await rt.queue.get(summaryJob.id))!;
    expect(done.status).toBe("succeeded");
    const messages = (await seba.get(`/rooms/${producto}/messages`)).json().messages;
    const posted = messages.at(-1);
    expect(posted).toMatchObject({ author: { type: "agent", id: seed.agents.teo } });
    expect(posted.text).toContain("Decisiones");
    expect(posted.text).toContain("Preguntas abiertas");
    expect(posted.attachments).toEqual([expect.objectContaining({ kind: "drive_file", fileId: files[0].id })]);
    const artifactsList = (await seba.get(`/rooms/${producto}/artifacts`)).json().artifacts;
    const minutes = artifactsList.find((a: any) => a.title === "Acta: Revisión de onboarding");
    expect(minutes.type).toBe("document");
    expect(minutes.currentRevision.content.points).toEqual(expect.arrayContaining([
      expect.stringContaining("Decisión: Decidimos lanzar el recorrido guiado"),
      "Tarea: Me encargo de prototipar el recorrido para el viernes 4 de diciembre. — Julia — el viernes 4 de diciembre",
      expect.stringContaining("Pregunta abierta: ¿Quién valida los precios con finanzas?")
    ]));
    expect((await seba.get(`/rooms/${producto}/google/meetings`)).json().meetings.find((m: any) => m.meetingCode === "abc-defg-hij"))
      .toMatchObject({ status: "imported", transcriptFileId: files[0].id, summaryJobId: summaryJob.id });
    expect(await events("google.meeting_imported", producto)).toHaveLength(1);
  });

  it("sin transcripción, falla con un mensaje claro", async () => {
    const res = await seba.post(`/rooms/${producto}/google/meetings/import`, { meetingCode: "zzz-zzzz-zzz" });
    await rt.queue.drain();
    expect((await rt.queue.get(res.json().jobId))!).toMatchObject({ status: "failed", error: { code: "google_meeting_not_found" } });
    expect(summarizeTranscript([{ participant: "Ana", text: "¿Cerramos el viernes?", startTime: "" }]).openQuestions).toHaveLength(1);
  });
});

describe("desconexión y cuenta de servicio", () => {
  it("desconectar revoca, borra el secreto y quita el índice de sus vínculos", async () => {
    const [conn] = await db.query<{ secret_name: string }>("SELECT secret_name FROM google_connection WHERE user_id = $1", [seed.users.julia]);
    expect((await julia.delete("/integrations/google/connection")).statusCode).toBe(204);
    expect(await db.query("SELECT 1 FROM vault_secret WHERE name = $1", [conn!.secret_name])).toEqual([]);
    const links = (await julia.get(`/rooms/${forma}/google/links`)).json().links;
    expect(links.find((l: any) => l.googleId === "sd_estudio")).toMatchObject({ status: "disconnected" });
    expect((await julia.get(`/rooms/${forma}/google/search?q=cobalto`)).json().results).toEqual([]);
  });

  it("sólo la administración configura la cuenta de servicio, que actúa dentro del dominio", async () => {
    const body = { method: "service_account", serviceAccountKey: { client_email: "agora@proyecto.iam.gserviceaccount.com" }, domain: "estudionorte.test", features: ["drive_read"] };
    expect((await julia.post("/integrations/google/connect", body)).statusCode).toBe(403);
    const res = await seba.post("/integrations/google/connect", body);
    expect(res.statusCode).toBe(201);
    expect(res.json().connection).toMatchObject({ kind: "service_account", domain: "estudionorte.test", features: ["drive_read"] });
    // Julia ya no tiene conexión propia: vincula con la cuenta de servicio y sus propios permisos.
    const link = await julia.post(`/rooms/${forma}/google/links`, { googleId: "doc_manual" });
    expect(link.statusCode).toBe(201);
    await rt.queue.drain();
    expect((await julia.get(`/rooms/${forma}/google/search?q=claridad`)).json().results).toHaveLength(1);
    // La cuenta de servicio no da permisos que no configuró la administración.
    const write = await julia.post(`/rooms/${forma}/artifacts/${seed.artifacts.forma}/google-export`, {});
    expect(write.json().error).toMatchObject({ code: "google_scope_missing", details: { features: ["drive_write"] } });
  });
});

describe("ningún token sale de la bóveda", () => {
  it("no aparece en respuestas, logs, eventos, trabajos, auditoría ni tablas de Google", async () => {
    const tokens = [...fake.issuedTokens];
    expect(tokens.length).toBeGreaterThan(3);
    const tables = ["event_outbox", "job", "job_step_result", "tool_audit", "tool_approval", "message", "google_connection", "google_oauth_state",
      "google_action", "google_link", "google_item", "google_chunk", "google_export", "google_meeting", "google_sync_state", "vault_secret", "artifact_revision"];
    const dump = [
      ...(await Promise.all(tables.map(async (table) => JSON.stringify(await db.query(`SELECT * FROM ${table}`))))),
      ...responses,
      ...logs
    ].join("\n");
    expect(logs.length).toBeGreaterThan(10);
    for (const token of tokens) expect(dump.includes(token), `token filtrado: ${token.slice(0, 12)}…`).toBe(false);
  });
});
