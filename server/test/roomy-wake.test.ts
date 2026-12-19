import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createTestContext, type ApiClient, type TestContext } from "./helpers.ts";
import { completion, json, mockServer, type MockRequest, type MockServer } from "./llm-mock.ts";
import { runtimeOf } from "../src/modules/jobs/runtime.ts";
import type { JobQueue } from "../src/modules/jobs/queue.ts";
import { delegateMention } from "../src/modules/agents/trigger.ts";
import { executeConfirmation, proposeWake } from "../src/modules/roomy/create.ts";
import type { ServerResponse } from "node:http";

let t: TestContext;
let sebaCookie: string;
let seba: ApiClient;
let formaId: string;
let tecnologiaId: string;
let claraId: string;
let nicoId: string;
let mock: MockServer;
let pendingCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
let agentReplyText = "Revisé el pedido y dejé el avance.";

const putAs = (cookie: string, url: string, payload: unknown) =>
  t.app.inject({ method: "PUT", url: `/api/v1${url}`, payload: payload as object, headers: { cookie } });

let emptyFirst = false;
let emptyAfterTool = false;

function handler(req: MockRequest, res: ServerResponse) {
  if (req.path.endsWith("/models")) return json(res, 200, { object: "list", data: [{ id: "modelo-barato", owned_by: "mock" }] });
  if (!req.path.endsWith("/chat/completions")) return json(res, 404, { error: "ruta desconocida" });
  const messages = Array.isArray(req.body?.messages) ? req.body.messages : [];
  const isRoomy = JSON.stringify(req.body ?? {}).includes("asistente personal de");
  if (!isRoomy) {
    return json(res, 200, completion({ role: "assistant", content: agentReplyText }));
  }
  const last = messages.at(-1);
  if (emptyFirst || (emptyAfterTool && last?.role === "tool")) {
    emptyFirst = false;
    return json(res, 200, completion({ role: "assistant", content: "" }));
  }
  if (last?.role === "tool") {
    const content = typeof last.content === "string" ? last.content : JSON.stringify(last.content);
    return json(res, 200, completion({ role: "assistant", content: "Resultado de Roomy: " + content.slice(0, 12000) }));
  }
  if (pendingCalls.length) {
    const calls = pendingCalls.splice(0);
    return json(res, 200, completion({
      role: "assistant",
      content: "",
      tool_calls: calls.map((call, index) => ({
        id: `call_${index + 1}`,
        type: "function",
        function: { name: call.name.replace(/\./g, "__"), arguments: JSON.stringify(call.args) }
      }))
    }));
  }
  return json(res, 200, completion({ role: "assistant", content: "No hice cambios." }));
}

async function cleanup() {
  await t.db.query("DELETE FROM llm_usage WHERE roomy_owner_user_id IS NOT NULL OR job_id IN (SELECT id FROM job WHERE kind = 'roomy.wake')");
  await t.db.query("DELETE FROM roomy_wake");
  await t.db.query("DELETE FROM roomy_handoff");
  await t.db.query("DELETE FROM roomy_draft");
  await t.db.query("DELETE FROM roomy_event");
  await t.db.query("DELETE FROM roomy_reminder");
  await t.db.query("DELETE FROM roomy_action");
  await t.db.query("DELETE FROM roomy_confirmation");
  await t.db.query("DELETE FROM roomy_message");
  await t.db.query("DELETE FROM roomy_thread");
  await t.db.query("DELETE FROM roomy_feature_switch");
  await t.db.query("DELETE FROM roomy_profile");
  await t.db.query("DELETE FROM roomy_config");
  await t.db.query("DELETE FROM agent_outbox");
  await t.db.query("DELETE FROM agent_inbox");
  await t.db.query("DELETE FROM agent_timer WHERE idempotency_key LIKE 'followup:%'");
  await t.db.query("DELETE FROM job WHERE kind = 'roomy.wake' OR idempotency_key LIKE 'roomy-wake:%'");
  await t.db.query("DELETE FROM message WHERE idempotency_key LIKE 'job:%' OR text LIKE '%[roomy-test]%'");
  await t.db.query("DELETE FROM room WHERE name LIKE '[roomy-test]%'");
}

async function enable(who: string, features: Record<string, boolean> = { read: true, create: true, room_write: true, wake: true }) {
  const complete = { read: false, create: false, room_write: false, wake: false, ...features };
  const config = await putAs(sebaCookie, "/roomy/admin/config", { enabled: true, hourlyReplyLimit: 40, dailyCostLimitUsd: 1, hourlyWakeLimit: 5, features: complete });
  expect(config.statusCode).toBe(200);
  const user = await putAs(sebaCookie, `/roomy/admin/users/${t.seed.users[who]}`, { enabled: true, features: complete });
  expect(user.statusCode).toBe(200);
}

async function listConfirmations(client: ApiClient): Promise<Array<{ id: string; actionType: string; status: string; payloadHash: string; summary: string; payload: Record<string, unknown>; wake?: { roomId: string; roomName: string; agentId: string; agentName: string; reason: string; estimatedCostUsd: number } }>> {
  return (await client.get("/roomy/me/confirmations")).json().confirmations;
}

async function pendingConfirmation(client: ApiClient, actionType: string) {
  const found = (await listConfirmations(client)).find((item) => item.status === "pending" && item.actionType === actionType);
  if (!found) throw new Error(`No hay confirmación pendiente para ${actionType}`);
  return found;
}

async function confirmAndExecute(client: ApiClient, id: string, payloadHash: string) {
  const confirmed = await client.post(`/roomy/me/confirmations/${id}/confirm`, { payloadHash });
  expect(confirmed.statusCode).toBe(200);
  expect(confirmed.json().confirmation.status).toBe("confirmed");
  return client.post(`/roomy/me/confirmations/${id}/execute`, { payloadHash });
}

async function proposeWakeViaChat(reason = "[roomy-test] Revisar el cartel de Forma.") {
  pendingCalls = [{ name: "agents.wake", args: { roomId: formaId, agentId: claraId, reason } }];
  const response = await seba.post("/roomy/me/messages", { text: "Despertá a Clara para revisar el cartel.", roomId: formaId });
  expect(response.statusCode).toBe(200);
  return response;
}

async function countJobs(kind = "roomy.wake") {
  return Number((await t.db.query<{ count: string }>("SELECT count(*) AS count FROM job WHERE kind = $1", [kind]))[0]!.count);
}

beforeAll(async () => {
  t = await createTestContext();
  formaId = t.seed.rooms.forma!;
  tecnologiaId = t.seed.rooms.tecnologia!;
  claraId = t.seed.agents.clara!;
  nicoId = t.seed.agents.nico!;
  sebaCookie = await t.login("seba");
  seba = t.as(sebaCookie);
  mock = await mockServer(handler);
  const provider = await seba.post("/model-providers", {
    kind: "openai_compatible", name: "Barato", baseUrl: `${mock.url}/v1`, locality: "cloud",
    apiKey: "sk-barato-prueba", defaults: { model: "modelo-barato" }
  });
  expect(provider.statusCode).toBe(201);
  const providerId = provider.json().provider.id as string;
  expect((await putAs(sebaCookie, "/models", {
    kind: "openai_compatible", id: "modelo-barato", type: "chat", enabled: true,
    capabilities: { tools: true }, pricing: { input: 0.1, output: 0.2 }
  })).statusCode).toBe(200);
  const agentConfig = await putAs(sebaCookie, `/rooms/${formaId}/agents/${claraId}/config`, { model: `${providerId}/modelo-barato` });
  expect(agentConfig.statusCode).toBe(200);
}, 60_000);

afterAll(async () => {
  await mock?.close();
  await t.close();
});

beforeEach(async () => {
  emptyFirst = emptyAfterTool = false;
  pendingCalls = [];
  agentReplyText = "Revisé el pedido y dejé el avance.";
  mock.requests.length = 0;
  await cleanup();
});

describe("Roomy etapa 5: despertar agentes con permiso aparte", () => {
  it("recupera un turno vacío y conserva una sola propuesta aunque falte el cierre", async () => {
    await enable("seba", { read: true, wake: true });
    emptyFirst = emptyAfterTool = true;
    const args = { roomId: formaId, agentId: claraId, reason: "Revisar el cartel" };
    pendingCalls = [{ name: "agents.wake", args }, { name: "agents.wake", args }];
    const response = await seba.post("/roomy/me/messages", { text: "¿Podés activar a Clara para que revise el cartel?", roomId: formaId });
    expect(response.statusCode).toBe(200);
    expect(response.json().message.body).toContain("Pendiente de tu confirmación");
    expect(await listConfirmations(seba)).toHaveLength(1);
    expect(await countJobs()).toBe(0);
  });

  it("recupera un pedido directo omitido por el modelo sin confundir negaciones ni duplicar tarjetas", async () => {
    await enable("seba", { read: true, wake: true });
    const send = (text: string) => seba.post("/roomy/me/messages", { text, roomId: formaId });
    await send("No despiertes a Clara");
    await send("Despertá a Clara en otra sala para revisar el cartel");
    expect(await listConfirmations(seba)).toHaveLength(0);
    const request = "Desperta a @Clara en Lanzamiento Forma para revisar el cartel";
    expect((await send(request)).json().message.body).toContain("Pendiente de tu confirmación");
    await send(request);
    expect(await listConfirmations(seba)).toHaveLength(1);
    expect(await countJobs()).toBe(0);
  });

  it("arranca con wake apagado, lo exige separado de create y room_write, y muestra agente, sala, motivo y costo antes de confirmar", async () => {
    await enable("seba", { read: true, create: true, room_write: true });
    const denied = await proposeWakeViaChat();
    expect(denied.json().message.body).toContain("roomy_feature_disabled");
    expect(await listConfirmations(seba)).toHaveLength(0);
    expect(await t.db.query("SELECT 1 FROM roomy_wake")).toHaveLength(0);
    expect(await countJobs()).toBe(0);

    await enable("seba", { read: true, wake: true });
    const me = (await seba.get("/roomy/me")).json();
    expect(me.features).toEqual({ read: true, create: false, room_write: false, wake: true });
    const proposed = await proposeWakeViaChat("[roomy-test] Revisar el cartel antes de publicar.");
    expect(proposed.json().message.body).toContain("requiresConfirmation");
    const confirmation = await pendingConfirmation(seba, "agent.wake");
    expect(confirmation.summary).toContain("Clara");
    expect(confirmation.summary).toContain("Lanzamiento Forma");
    expect(confirmation.summary).toContain("[roomy-test] Revisar el cartel antes de publicar.");
    expect(confirmation.summary).toMatch(/Costo estimado: US\$ \d+\.\d{4}/);
    expect(confirmation.payload).toMatchObject({ roomId: formaId, agentId: claraId, reason: "[roomy-test] Revisar el cartel antes de publicar." });
    expect(Number(confirmation.payload.estimatedCostUsd)).toBeGreaterThan(0);
    expect(await t.db.query("SELECT 1 FROM roomy_wake")).toHaveLength(0);
    expect(await countJobs()).toBe(0);

    const executed = await confirmAndExecute(seba, confirmation.id, confirmation.payloadHash);
    expect(executed.statusCode).toBe(200);
    const wake = executed.json().result.wake;
    expect(wake).toMatchObject({
      ownerUserId: t.seed.users.seba, roomId: formaId, agentId: claraId,
      reason: "[roomy-test] Revisar el cartel antes de publicar.", status: "queued", depth: 1, parentWakeId: null
    });
    expect(wake.estimatedCostUsd).toBeGreaterThan(0);
    expect(executed.json().action).toMatchObject({ status: "executed", targetType: "roomy_wake", targetId: wake.id });
    const [jobRow] = await t.db.query<{ kind: string; created_by_type: string; created_by_id: string; status: string }>(
      "SELECT kind, created_by_type, created_by_id, status FROM job WHERE id = $1", [wake.jobId]
    );
    expect(jobRow).toMatchObject({ kind: "roomy.wake", created_by_type: "human", created_by_id: t.seed.users.seba, status: "queued" });

    const drained = await runtimeOf(t.app.agora).queue.drain();
    expect(drained).toBeGreaterThanOrEqual(1);
    const [finished] = await t.db.query<{ status: string; actual_cost_usd: string; error_code: string | null }>(
      "SELECT status, actual_cost_usd, error_code FROM roomy_wake WHERE id = $1", [wake.id]
    );
    expect(finished).toMatchObject({ status: "succeeded", error_code: null });
    expect(Number(finished!.actual_cost_usd)).toBeGreaterThanOrEqual(0);
    const messages = (await seba.get(`/rooms/${formaId}/messages`)).json().messages as Array<{ author: { type: string; id: string }; text: string }>;
    expect(messages.some((message) => message.author.type === "agent" && message.author.id === claraId && message.text.includes("Revisé el pedido"))).toBe(true);
    const wakes = (await seba.get("/roomy/me/wakes")).json().wakes;
    expect(wakes).toHaveLength(1);
    expect(wakes[0]).toMatchObject({
      id: wake.id, ownerUserId: t.seed.users.seba, ownerName: "Seba", roomId: formaId, roomName: "Lanzamiento Forma",
      agentId: claraId, agentName: "Clara", reason: "[roomy-test] Revisar el cartel antes de publicar.", status: "succeeded"
    });
    expect(wakes[0].estimatedCostUsd).toBeGreaterThan(0);
    expect(wakes[0].actualCostUsd).toBeGreaterThanOrEqual(0);
  });

  it("aplica el tope de 5 despertares por persona por hora y los topes de respuestas y gasto", async () => {
    await enable("seba");
    for (let index = 0; index < 5; index += 1) {
      const proposed = await proposeWakeViaChat(`[roomy-test] Despertar número ${index + 1}.`);
      expect(proposed.json().message.body).toContain("requiresConfirmation");
      const confirmation = await pendingConfirmation(seba, "agent.wake");
      const executed = await confirmAndExecute(seba, confirmation.id, confirmation.payloadHash);
      expect(executed.statusCode).toBe(200);
    }
    const sixth = await proposeWakeViaChat("[roomy-test] Despertar número 6.");
    expect(sixth.json().message.body).toContain("roomy_wake_hourly_limit");
    expect((await listConfirmations(seba)).filter((item) => item.actionType === "agent.wake")).toHaveLength(5);
    expect(await t.db.query("SELECT 1 FROM roomy_wake")).toHaveLength(5);
    const usage = (await seba.get("/roomy/me/usage")).json().usage;
    expect(usage).toMatchObject({ lastHourWakes: 5 });
    expect(usage.limits).toMatchObject({ hourlyWakeLimit: 5, remainingHourlyWakes: 0 });

    await cleanup();
    await enable("seba");
    const proposed = await proposeWakeViaChat("[roomy-test] Despertar con tope de gasto.");
    const confirmation = await pendingConfirmation(seba, "agent.wake");
    expect((await putAs(sebaCookie, "/roomy/admin/config", { dailyCostLimitUsd: 0.0001 })).statusCode).toBe(200);
    expect((await seba.post(`/roomy/me/confirmations/${confirmation.id}/confirm`, { payloadHash: confirmation.payloadHash })).statusCode).toBe(200);
    const costBlocked = await seba.post(`/roomy/me/confirmations/${confirmation.id}/execute`, { payloadHash: confirmation.payloadHash });
    expect(costBlocked.statusCode).toBe(429);
    expect(costBlocked.json()).toMatchObject({ error: { code: "roomy_daily_cost_limit" } });
    expect(await t.db.query("SELECT 1 FROM roomy_wake")).toHaveLength(0);
    expect(await countJobs()).toBe(0);

    await cleanup();
    await enable("seba");
    const proposedReply = await proposeWakeViaChat("[roomy-test] Despertar con tope de respuestas.");
    const replyConfirmation = await pendingConfirmation(seba, "agent.wake");
    expect((await putAs(sebaCookie, "/roomy/admin/config", { hourlyReplyLimit: 0 })).statusCode).toBe(200);
    expect((await seba.post(`/roomy/me/confirmations/${replyConfirmation.id}/confirm`, { payloadHash: replyConfirmation.payloadHash })).statusCode).toBe(200);
    const replyBlocked = await seba.post(`/roomy/me/confirmations/${replyConfirmation.id}/execute`, { payloadHash: replyConfirmation.payloadHash });
    expect(replyBlocked.statusCode).toBe(429);
    expect(replyBlocked.json()).toMatchObject({ error: { code: "roomy_hourly_limit" } });
    expect(await t.db.query("SELECT 1 FROM roomy_wake")).toHaveLength(0);
    expect(await countJobs()).toBe(0);
  });

  it("bloquea cadenas: un agente no usa Roomy, no encadena a otro agente y Roomy no se despierta a sí mismo", async () => {
    await enable("seba");
    const runtime = runtimeOf(t.app.agora);
    const claraActor = t.actor("clara");
    await expect(proposeWake(runtime, claraActor, { turnId: "turno", userMessageId: "mensaje", callKey: "clave" }, {
      roomId: formaId, agentId: nicoId, reason: "[roomy-test] Un agente intenta despertar a otro."
    })).rejects.toMatchObject({ statusCode: 403, code: "forbidden" });
    await expect(executeConfirmation(runtime, claraActor, "00000000-0000-0000-0000-000000000000", "hash")).rejects.toMatchObject({ statusCode: 403, code: "forbidden" });

    pendingCalls = [{ name: "agents.wake", args: { roomId: formaId, agentId: t.seed.users.seba, reason: "[roomy-test] Despertar a una persona." } }];
    const humanTarget = await seba.post("/roomy/me/messages", { text: "Despertá a Seba." });
    expect(humanTarget.statusCode).toBe(200);
    expect(humanTarget.json().message.body).toContain("not_found");
    expect(await listConfirmations(seba)).toHaveLength(0);

    pendingCalls = [{ name: "agents.wake", args: { roomId: tecnologiaId, agentId: claraId, reason: "[roomy-test] Despertar fuera de sala." } }];
    const outsideRoom = await seba.post("/roomy/me/messages", { text: "Despertá a Clara en Tecnología." });
    expect(outsideRoom.statusCode).toBe(200);
    expect(outsideRoom.json().message.body).toContain("not_found");
    expect(await listConfirmations(seba)).toHaveLength(0);

    const proposed = await proposeWakeViaChat("[roomy-test] Despertar para probar cadena.");
    const confirmation = await pendingConfirmation(seba, "agent.wake");
    const executed = await confirmAndExecute(seba, confirmation.id, confirmation.payloadHash);
    expect(executed.statusCode).toBe(200);
    const wake = executed.json().result.wake;
    expect(wake).toMatchObject({ depth: 1, parentWakeId: null });
    const [jobRow] = await t.db.query<{ created_by_type: string; created_by_id: string }>(
      "SELECT created_by_type, created_by_id FROM job WHERE id = $1", [wake.jobId]
    );
    expect(jobRow).toMatchObject({ created_by_type: "human", created_by_id: t.seed.users.seba });

    agentReplyText = "Listo. @Nico revisá esto por favor.";
    await runtimeOf(t.app.agora).queue.drain();
    const [reply] = await t.db.query<{ id: string; seq: string; text: string; created_at: Date }>(
      "SELECT id, seq, text, created_at FROM message WHERE room_id = $1 AND author_type = 'agent' AND author_id = $2 ORDER BY seq DESC LIMIT 1",
      [formaId, claraId]
    );
    expect(reply?.text).toContain("@Nico");
    const fakeQueue = {
      enqueueTx: async () => { throw new Error("No debería encolar una cadena."); }
    } as unknown as JobQueue;
    const enqueued = await delegateMention(t.db, fakeQueue, t.seed.orgId, formaId, {
      id: reply!.id, seq: String(reply!.seq), roomId: formaId,
      author: { type: "agent", id: claraId }, text: reply!.text,
      replyTo: null, attachments: [], artifactRevisionId: null, createdAt: new Date(reply!.created_at).toISOString()
    });
    expect(enqueued).toBe(0);
    expect(await t.db.query("SELECT 1 FROM job WHERE kind = 'agent.reply' AND idempotency_key LIKE 'mention:%'")).toHaveLength(0);
    expect(await t.db.query("SELECT 1 FROM agent_timer WHERE idempotency_key LIKE 'followup:%'")).toHaveLength(0);
    expect(nicoId).toBeTruthy();
  });

  it("corta de inmediato por organización y por usuario sin deshacer datos", async () => {
    await enable("seba");
    const proposed = await proposeWakeViaChat("[roomy-test] Despertar que se corta por organización.");
    const confirmation = await pendingConfirmation(seba, "agent.wake");
    expect((await putAs(sebaCookie, "/roomy/admin/config", { enabled: false })).statusCode).toBe(200);
    const turnBlocked = await seba.post("/roomy/me/messages", { text: "¿Seguís ahí?" });
    expect(turnBlocked.statusCode).toBe(403);
    expect(turnBlocked.json()).toMatchObject({ error: { code: "roomy_disabled" } });
    const executeBlocked = await seba.post(`/roomy/me/confirmations/${confirmation.id}/execute`, { payloadHash: confirmation.payloadHash });
    expect(executeBlocked.statusCode).toBe(403);
    expect(executeBlocked.json()).toMatchObject({ error: { code: "roomy_disabled" } });
    expect(await t.db.query("SELECT 1 FROM roomy_wake")).toHaveLength(0);
    expect(await countJobs()).toBe(0);

    expect((await putAs(sebaCookie, "/roomy/admin/config", { enabled: true })).statusCode).toBe(200);
    expect((await seba.post(`/roomy/me/confirmations/${confirmation.id}/confirm`, { payloadHash: confirmation.payloadHash })).statusCode).toBe(200);
    const queued = await seba.post(`/roomy/me/confirmations/${confirmation.id}/execute`, { payloadHash: confirmation.payloadHash });
    expect(queued.statusCode).toBe(200);
    const wakeId = queued.json().result.wake.id as string;
    expect((await putAs(sebaCookie, "/roomy/admin/config", { enabled: false })).statusCode).toBe(200);
    await runtimeOf(t.app.agora).queue.drain();
    const [cancelled] = await t.db.query<{ status: string; error_code: string | null; job_id: string | null }>(
      "SELECT status, error_code, job_id FROM roomy_wake WHERE id = $1", [wakeId]
    );
    expect(cancelled).toMatchObject({ status: "cancelled", error_code: "roomy_disabled" });
    expect(cancelled!.job_id).toBeTruthy();
    expect(await t.db.query("SELECT 1 FROM message WHERE room_id = $1 AND author_type = 'agent' AND author_id = $2 AND text LIKE '%Revisé el pedido%'", [formaId, claraId])).toHaveLength(0);
    expect((await seba.get("/roomy/me/wakes")).json().wakes[0]).toMatchObject({ id: wakeId, status: "cancelled", errorCode: "roomy_disabled" });
    expect((await putAs(sebaCookie, "/roomy/admin/config", { enabled: true })).statusCode).toBe(200);

    await cleanup();
    await enable("seba");
    const proposedUser = await proposeWakeViaChat("[roomy-test] Despertar que se corta por usuario.");
    const userConfirmation = await pendingConfirmation(seba, "agent.wake");
    expect((await putAs(sebaCookie, `/roomy/admin/users/${t.seed.users.seba}`, { enabled: false })).statusCode).toBe(200);
    const userTurnBlocked = await seba.post("/roomy/me/messages", { text: "¿Seguís ahí?" });
    expect(userTurnBlocked.statusCode).toBe(403);
    expect(userTurnBlocked.json()).toMatchObject({ error: { code: "roomy_disabled" } });
    const userExecuteBlocked = await seba.post(`/roomy/me/confirmations/${userConfirmation.id}/execute`, { payloadHash: userConfirmation.payloadHash });
    expect(userExecuteBlocked.statusCode).toBe(403);
    expect(await t.db.query("SELECT 1 FROM roomy_wake")).toHaveLength(0);
    expect((await putAs(sebaCookie, `/roomy/admin/users/${t.seed.users.seba}`, { enabled: true })).statusCode).toBe(200);
    expect((await seba.post(`/roomy/me/confirmations/${userConfirmation.id}/confirm`, { payloadHash: userConfirmation.payloadHash })).statusCode).toBe(200);
    const userQueued = await seba.post(`/roomy/me/confirmations/${userConfirmation.id}/execute`, { payloadHash: userConfirmation.payloadHash });
    expect(userQueued.statusCode).toBe(200);
    const userWakeId = userQueued.json().result.wake.id as string;
    expect((await putAs(sebaCookie, `/roomy/admin/users/${t.seed.users.seba}`, { enabled: false })).statusCode).toBe(200);
    await runtimeOf(t.app.agora).queue.drain();
    const [userCancelled] = await t.db.query<{ status: string; error_code: string | null }>(
      "SELECT status, error_code FROM roomy_wake WHERE id = $1", [userWakeId]
    );
    expect(userCancelled).toMatchObject({ status: "cancelled", error_code: "roomy_disabled" });
    expect(await t.db.query("SELECT 1 FROM message WHERE room_id = $1 AND author_type = 'agent' AND author_id = $2 AND text LIKE '%Revisé el pedido%'", [formaId, claraId])).toHaveLength(0);
    expect((await putAs(sebaCookie, `/roomy/admin/users/${t.seed.users.seba}`, { enabled: true })).statusCode).toBe(200);
  });

  it("respeta la membresía del agente y del dueño al ejecutar y al correr el trabajo", async () => {
    await enable("seba");
    const created = await seba.post("/rooms", { name: "[roomy-test] Wake membresía", description: "Sala para probar membresía.", kind: "project" });
    expect(created.statusCode).toBe(201);
    const roomId = created.json().room.id as string;
    expect((await seba.post(`/rooms/${roomId}/members`, { members: [{ type: "agent", id: claraId, role: "agent" }] })).statusCode).toBe(201);

    pendingCalls = [{ name: "agents.wake", args: { roomId, agentId: claraId, reason: "[roomy-test] Despertar antes de quitar al agente." } }];
    expect((await seba.post("/roomy/me/messages", { text: "Despertá a Clara en la sala nueva." })).statusCode).toBe(200);
    const confirmation = await pendingConfirmation(seba, "agent.wake");
    expect((await seba.delete(`/rooms/${roomId}/members/agent/${claraId}`)).statusCode).toBe(204);
    expect((await seba.post(`/roomy/me/confirmations/${confirmation.id}/confirm`, { payloadHash: confirmation.payloadHash })).statusCode).toBe(200);
    const stale = await seba.post(`/roomy/me/confirmations/${confirmation.id}/execute`, { payloadHash: confirmation.payloadHash });
    expect(stale.statusCode).toBe(404);
    expect(stale.json()).toMatchObject({ error: { code: "not_found" } });
    expect(await t.db.query("SELECT 1 FROM roomy_wake")).toHaveLength(0);
    expect(await countJobs()).toBe(0);

    expect((await seba.post(`/rooms/${roomId}/members`, { members: [{ type: "agent", id: claraId, role: "agent" }] })).statusCode).toBe(201);
    pendingCalls = [{ name: "agents.wake", args: { roomId, agentId: claraId, reason: "[roomy-test] Despertar que pierde membresía al correr." } }];
    expect((await seba.post("/roomy/me/messages", { text: "Despertá a Clara otra vez." })).statusCode).toBe(200);
    const second = await pendingConfirmation(seba, "agent.wake");
    const executed = await confirmAndExecute(seba, second.id, second.payloadHash);
    expect(executed.statusCode).toBe(200);
    const wakeId = executed.json().result.wake.id as string;
    expect((await seba.delete(`/rooms/${roomId}/members/agent/${claraId}`)).statusCode).toBe(204);
    await runtimeOf(t.app.agora).queue.drain();
    const [cancelled] = await t.db.query<{ status: string; error_code: string | null }>(
      "SELECT status, error_code FROM roomy_wake WHERE id = $1", [wakeId]
    );
    expect(cancelled).toMatchObject({ status: "cancelled", error_code: "not_found" });
    expect(await t.db.query("SELECT 1 FROM message WHERE room_id = $1 AND author_type = 'agent'", [roomId])).toHaveLength(0);
    expect(await t.db.query("SELECT 1 FROM roomy_action WHERE id = $1 AND on_behalf_of_user_id = $2 AND actor_kind = 'roomy'", [executed.json().result.wake.actionId, t.seed.users.seba])).toHaveLength(1);
  });

  it("el panel muestra la confirmación de agent.wake y la lista de despertares con estado y costo", async () => {
    await enable("seba");
    const proposed = await proposeWakeViaChat("[roomy-test] Revisar el panel de despertares.");
    expect(proposed.json().message.body).toContain("requiresConfirmation");
    const confirmation = await pendingConfirmation(seba, "agent.wake");
    expect(confirmation).toMatchObject({
      wake: {
        roomId: formaId, roomName: "Lanzamiento Forma", agentId: claraId, agentName: "Clara",
        reason: "[roomy-test] Revisar el panel de despertares."
      }
    });
    expect(Number(confirmation.wake?.estimatedCostUsd)).toBeGreaterThan(0);
    const executed = await confirmAndExecute(seba, confirmation.id, confirmation.payloadHash);
    expect(executed.statusCode).toBe(200);
    await runtimeOf(t.app.agora).queue.drain();
    const wakes = (await seba.get("/roomy/me/wakes")).json().wakes;
    expect(wakes[0]).toMatchObject({ status: "succeeded", agentName: "Clara", roomName: "Lanzamiento Forma" });
    expect(Number(wakes[0].actualCostUsd)).toBeGreaterThanOrEqual(0);
    const html = await import("node:fs").then((fs) => fs.readFileSync(new URL("../../dist/workspace.html", import.meta.url), "utf8"));
    const script = await import("node:fs").then((fs) => fs.readFileSync(new URL("../../dist/roomy-panel.js", import.meta.url), "utf8"));
    const css = await import("node:fs").then((fs) => fs.readFileSync(new URL("../../dist/roomy-panel.css", import.meta.url), "utf8"));
    expect(html).toMatch(/<details id="roomy-wakes" class="roomy-wakes" hidden>/);
    expect(html).toContain('<summary>Actividad de agentes');
    expect(script).toContain('/roomy/me/wakes');
    expect(script).toContain('agent.wake');
    expect(script).toContain('Costo estimado');
    expect(script).toContain('Costo real');
    expect(css).toContain('.roomy-wakes');
    expect(css).toContain('.roomy-confirm-details');
  });
});
