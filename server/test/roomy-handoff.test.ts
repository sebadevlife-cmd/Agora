import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createTestContext, type ApiClient, type TestContext } from "./helpers.ts";
import { completion, json, mockServer, type MockRequest, type MockServer } from "./llm-mock.ts";
import type { ServerResponse } from "node:http";

let t: TestContext;
let sebaCookie: string;
let juliaCookie: string;
let seba: ApiClient;
let julia: ApiClient;
let formaId: string;
let productoId: string;
let tecnologiaId: string;
let mock: MockServer;
let pendingCalls: Array<{ name: string; args: Record<string, unknown> }> = [];

const putAs = (cookie: string, url: string, payload: unknown) =>
  t.app.inject({ method: "PUT", url: `/api/v1${url}`, payload: payload as object, headers: { cookie } });

function handler(req: MockRequest, res: ServerResponse) {
  if (req.path.endsWith("/models")) return json(res, 200, { object: "list", data: [{ id: "modelo-barato", owned_by: "mock" }] });
  if (!req.path.endsWith("/chat/completions")) return json(res, 404, { error: "ruta desconocida" });
  const messages = Array.isArray(req.body?.messages) ? req.body.messages : [];
  const last = messages.at(-1);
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
  await t.db.query("DELETE FROM llm_usage WHERE roomy_owner_user_id IS NOT NULL");
  await t.db.query("DELETE FROM roomy_handoff");
  await t.db.query("DELETE FROM roomy_draft");
  await t.db.query("DELETE FROM roomy_event");
  await t.db.query("DELETE FROM roomy_reminder");
  await t.db.query("DELETE FROM roomy_wake");
  await t.db.query("DELETE FROM roomy_action");
  await t.db.query("DELETE FROM roomy_confirmation");
  await t.db.query("DELETE FROM roomy_message");
  await t.db.query("DELETE FROM roomy_thread");
  await t.db.query("DELETE FROM roomy_feature_switch");
  await t.db.query("DELETE FROM roomy_profile");
  await t.db.query("DELETE FROM roomy_config");
  await t.db.query("DELETE FROM org_document WHERE title LIKE '[roomy-test]%'");
  await t.db.query("DELETE FROM alert WHERE title LIKE '[roomy-test]%'");
  await t.db.query("DELETE FROM desk_task WHERE title LIKE '[roomy-test]%'");
  await t.db.query("DELETE FROM desk_project WHERE title LIKE '[roomy-test]%'");
  await t.db.query("DELETE FROM job WHERE idempotency_key LIKE 'roomy-test:%'");
  await t.db.query("DELETE FROM message WHERE idempotency_key LIKE 'roomy-confirm:%' OR text LIKE '%[roomy-test]%'");
  await t.db.query("DELETE FROM room WHERE name LIKE '[roomy-test]%'");
}

async function enable(who: string, features: Record<string, boolean> = { read: true, create: true, room_write: true }) {
  const complete = { read: false, create: false, room_write: false, wake: false, ...features };
  const config = await putAs(sebaCookie, "/roomy/admin/config", { enabled: true, hourlyReplyLimit: 40, dailyCostLimitUsd: 1, features: complete });
  expect(config.statusCode).toBe(200);
  const user = await putAs(sebaCookie, `/roomy/admin/users/${t.seed.users[who]}`, { enabled: true, features: complete });
  expect(user.statusCode).toBe(200);
}

async function listConfirmations(client: ApiClient): Promise<Array<{ id: string; actionType: string; status: string; payloadHash: string; summary: string }>> {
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

async function countJobs() {
  return Number((await t.db.query<{ count: string }>("SELECT count(*) AS count FROM job"))[0]!.count);
}

async function countWakes() {
  return Number((await t.db.query<{ count: string }>("SELECT count(*) AS count FROM roomy_wake"))[0]!.count);
}

beforeAll(async () => {
  t = await createTestContext();
  formaId = t.seed.rooms.forma!;
  productoId = t.seed.rooms.producto!;
  tecnologiaId = t.seed.rooms.tecnologia!;
  sebaCookie = await t.login("seba");
  juliaCookie = await t.login("julia");
  seba = t.as(sebaCookie);
  julia = t.as(juliaCookie);
  mock = await mockServer(handler);
  const provider = await seba.post("/model-providers", {
    kind: "openai_compatible", name: "Barato", baseUrl: `${mock.url}/v1`, locality: "cloud",
    apiKey: "sk-barato-prueba", defaults: { model: "modelo-barato" }
  });
  expect(provider.statusCode).toBe(201);
  expect((await putAs(sebaCookie, "/models", {
    kind: "openai_compatible", id: "modelo-barato", type: "chat", enabled: true,
    capabilities: { tools: true }, pricing: { input: 0.1, output: 0.2 }
  })).statusCode).toBe(200);
}, 60_000);

afterAll(async () => {
  await mock?.close();
  await t.close();
});

beforeEach(async () => {
  pendingCalls = [];
  mock.requests.length = 0;
  await cleanup();
});

describe("Roomy etapa 4: mover trabajo sin despertar agentes", () => {
  it("bloquea el handoff a una sala donde el dueño no es miembro y si le sacan la membresía antes de ejecutar", async () => {
    await enable("julia");
    pendingCalls = [{ name: "handoffs.propose", args: { toRoomId: tecnologiaId, summary: "[roomy-test] Pasar el plan a Tecnología." } }];
    const denied = await julia.post("/roomy/me/messages", { text: "Pasá este trabajo a Tecnología." });
    expect(denied.statusCode).toBe(200);
    expect(denied.json().message.body).toContain("not_found");
    expect(await listConfirmations(julia)).toHaveLength(0);
    expect(await t.db.query("SELECT 1 FROM roomy_handoff WHERE user_id = $1", [t.seed.users.julia])).toHaveLength(0);
    expect(await t.db.query("SELECT 1 FROM message WHERE room_id = $1 AND text LIKE '%[roomy-test]%'", [tecnologiaId])).toHaveLength(0);

    const createdRoom = await seba.post("/rooms", { name: "[roomy-test] Destino handoff", description: "Sala de destino de prueba.", kind: "project" });
    expect(createdRoom.statusCode).toBe(201);
    const targetRoomId = createdRoom.json().room.id as string;
    expect((await seba.post(`/rooms/${targetRoomId}/members`, { members: [{ type: "human", id: t.seed.users.julia, role: "editor" }] })).statusCode).toBe(201);

    pendingCalls = [{ name: "handoffs.propose", args: { toRoomId: targetRoomId, fromRoomId: formaId, summary: "[roomy-test] Handoff que pierde acceso." } }];
    const proposed = await julia.post("/roomy/me/messages", { text: "Proponé el handoff a la sala nueva." });
    expect(proposed.statusCode).toBe(200);
    expect(proposed.json().message.body).toContain("requiresConfirmation");
    const confirmation = await pendingConfirmation(julia, "handoff.propose");
    expect(await t.db.query("SELECT 1 FROM message WHERE room_id = $1", [targetRoomId])).toHaveLength(0);

    expect((await seba.delete(`/rooms/${targetRoomId}/members/human/${t.seed.users.julia}`)).statusCode).toBe(204);
    expect((await julia.post(`/roomy/me/confirmations/${confirmation.id}/confirm`, { payloadHash: confirmation.payloadHash })).statusCode).toBe(200);
    const executed = await julia.post(`/roomy/me/confirmations/${confirmation.id}/execute`, { payloadHash: confirmation.payloadHash });
    expect(executed.statusCode).toBe(404);
    expect(executed.json()).toMatchObject({ error: { code: "not_found" } });
    expect(await t.db.query("SELECT 1 FROM message WHERE room_id = $1", [targetRoomId])).toHaveLength(0);
    expect(await t.db.query("SELECT 1 FROM roomy_handoff WHERE user_id = $1", [t.seed.users.julia])).toHaveLength(0);
  });

  it("publica resumen, crea seguimientos con dueño y propone handoff sólo tras confirmar, sin crear trabajos ni wake", async () => {
    await enable("seba");
    const jobsBefore = await countJobs();
    const wakesBefore = await countWakes();
    const juliaId = t.seed.users.julia!;

    pendingCalls = [{ name: "rooms.summarize", args: { roomId: formaId, summary: "[roomy-test] Resumen del día: dos tareas listas." } }];
    const summaryProposal = await seba.post("/roomy/me/messages", { text: "Resumí para la sala.", roomId: formaId });
    expect(summaryProposal.statusCode).toBe(200);
    const summaryConfirmation = await pendingConfirmation(seba, "room.summary");
    const roomMessagesBefore = (await seba.get(`/rooms/${formaId}/messages`)).json().messages.length as number;
    expect((await seba.get(`/rooms/${formaId}/messages`)).json().messages.filter((m: { text: string }) => m.text.includes("[roomy-test] Resumen del día"))).toHaveLength(0);
    const summaryDone = await confirmAndExecute(seba, summaryConfirmation.id, summaryConfirmation.payloadHash);
    expect(summaryDone.statusCode).toBe(200);
    expect(summaryDone.json().result.message).toMatchObject({ author: { type: "human", id: t.seed.users.seba } });
    expect(summaryDone.json().result.message.text).toContain("Roomy (en nombre de ");
    expect(summaryDone.json().result.message.text).toContain("Resumen para la sala");
    expect(summaryDone.json().result.message.text).toContain("[roomy-test] Resumen del día: dos tareas listas.");
    expect(summaryDone.json().action).toMatchObject({ status: "executed", targetType: "message", targetId: summaryDone.json().result.message.id });
    expect((await seba.get(`/rooms/${formaId}/messages`)).json().messages).toHaveLength(roomMessagesBefore + 1);

    pendingCalls = [{ name: "followups.create", args: { kind: "task", roomId: formaId, title: "[roomy-test] Seguimiento con Julia", details: "Revisar la propuesta.", ownerId: juliaId } }];
    expect((await seba.post("/roomy/me/messages", { text: "Dejá un seguimiento como tarea con Julia.", roomId: formaId })).statusCode).toBe(200);
    const taskConfirmation = await pendingConfirmation(seba, "followup.create");
    expect(await t.db.query("SELECT 1 FROM desk_task WHERE title = '[roomy-test] Seguimiento con Julia'")).toHaveLength(0);
    const taskDone = await confirmAndExecute(seba, taskConfirmation.id, taskConfirmation.payloadHash);
    expect(taskDone.statusCode).toBe(200);
    expect(taskDone.json().result.followup).toMatchObject({ kind: "task", title: "[roomy-test] Seguimiento con Julia", ownerType: "human", ownerId: juliaId, status: "pendiente" });
    const [taskRow] = await t.db.query<{ owner_type: string; owner_id: string; status: string }>("SELECT owner_type, owner_id, status FROM desk_task WHERE title = '[roomy-test] Seguimiento con Julia'");
    expect(taskRow).toMatchObject({ owner_type: "human", owner_id: juliaId, status: "pendiente" });

    pendingCalls = [{ name: "followups.create", args: { kind: "event", roomId: formaId, title: "[roomy-test] Seguimiento evento", details: "Revisar el avance.", startsAt: "2026-12-23T14:00:00-03:00", endsAt: "2026-12-23T15:00:00-03:00", location: "Sala chica", ownerId: juliaId } }];
    expect((await seba.post("/roomy/me/messages", { text: "Dejá un seguimiento como evento con Julia.", roomId: formaId })).statusCode).toBe(200);
    const eventConfirmation = await pendingConfirmation(seba, "followup.create");
    const eventDone = await confirmAndExecute(seba, eventConfirmation.id, eventConfirmation.payloadHash);
    expect(eventDone.statusCode).toBe(200);
    expect(eventDone.json().result.followup.event).toMatchObject({
      roomId: formaId, title: "[roomy-test] Seguimiento evento", status: "scheduled",
      owner: { type: "human", id: juliaId }
    });
    const [eventRow] = await t.db.query<{ room_id: string; owner_type: string; owner_id: string; status: string }>("SELECT room_id, owner_type, owner_id, status FROM roomy_event WHERE title = '[roomy-test] Seguimiento evento'");
    expect(eventRow).toMatchObject({ room_id: formaId, owner_type: "human", owner_id: juliaId, status: "scheduled" });

    pendingCalls = [{ name: "events.create", args: { title: "[roomy-test] Evento de sala", startsAt: "2026-12-24T10:00:00-03:00", roomId: formaId } }];
    expect((await seba.post("/roomy/me/messages", { text: "Creá un evento en la sala.", roomId: formaId })).statusCode).toBe(200);
    const roomEventConfirmation = await pendingConfirmation(seba, "event.create");
    expect(await t.db.query("SELECT 1 FROM roomy_event WHERE title = '[roomy-test] Evento de sala'")).toHaveLength(0);
    const roomEventDone = await confirmAndExecute(seba, roomEventConfirmation.id, roomEventConfirmation.payloadHash);
    expect(roomEventDone.statusCode).toBe(200);
    const [roomEventRow] = await t.db.query<{ room_id: string; owner_type: string; owner_id: string }>("SELECT room_id, owner_type, owner_id FROM roomy_event WHERE title = '[roomy-test] Evento de sala'");
    expect(roomEventRow).toMatchObject({ room_id: formaId, owner_type: "human", owner_id: t.seed.users.seba });

    const productoBefore = (await seba.get(`/rooms/${productoId}/messages`)).json().messages.length as number;
    pendingCalls = [{ name: "handoffs.propose", args: { toRoomId: productoId, fromRoomId: formaId, summary: "[roomy-test] Paso el tema de producto al equipo de Producto." } }];
    expect((await seba.post("/roomy/me/messages", { text: "Proponé un handoff a Producto.", roomId: formaId })).statusCode).toBe(200);
    const handoffConfirmation = await pendingConfirmation(seba, "handoff.propose");
    expect((await seba.get(`/rooms/${productoId}/messages`)).json().messages).toHaveLength(productoBefore);
    const handoffDone = await confirmAndExecute(seba, handoffConfirmation.id, handoffConfirmation.payloadHash);
    expect(handoffDone.statusCode).toBe(200);
    const handoff = handoffDone.json().result.handoff;
    expect(handoff).toMatchObject({ fromRoomId: formaId, toRoomId: productoId, scope: null });
    expect(handoff.request).toMatchObject({
      requestId: handoff.id, fromUserId: t.seed.users.seba, fromRoomId: formaId, toRoomId: productoId,
      via: "roomy", intent: "[roomy-test] Paso el tema de producto al equipo de Producto."
    });
    expect(handoff.message.text).toContain("Roomy (en nombre de ");
    expect(handoff.message.text).toContain("Handoff desde Lanzamiento Forma");
    expect(handoff.message.text).toContain("[roomy-test] Paso el tema de producto");
    expect(handoff.message.author).toMatchObject({ type: "human", id: t.seed.users.seba });
    expect((await seba.get(`/rooms/${productoId}/messages`)).json().messages).toHaveLength(productoBefore + 1);
    const [handoffRow] = await t.db.query<{ from_room_id: string; to_room_id: string; message_id: string }>("SELECT from_room_id, to_room_id, message_id FROM roomy_handoff WHERE id = $1", [handoff.id]);
    expect(handoffRow).toMatchObject({ from_room_id: formaId, to_room_id: productoId, message_id: handoff.message.id });
    const [requestRow] = await t.db.query<{ request_id: string; status: string; result_summary: string; intent: string }>(
      "SELECT request_id, status, result_summary, request->>'intent' AS intent FROM roomy_handoff WHERE id = $1", [handoff.id]);
    expect(requestRow).toMatchObject({
      request_id: handoff.id, status: "received", result_summary: "",
      intent: "[roomy-test] Paso el tema de producto al equipo de Producto."
    });
    expect(handoffDone.json().action).toMatchObject({ status: "executed", targetType: "handoff", targetId: handoff.id });

    expect(await countJobs()).toBe(jobsBefore);
    expect(await countWakes()).toBe(wakesBefore);
    expect(await t.db.query("SELECT 1 FROM desk_task WHERE title LIKE '[roomy-test]%' AND owner_type = 'agent'")).toHaveLength(0);
    expect(await t.db.query("SELECT 1 FROM roomy_wake")).toHaveLength(0);
  });

  it("exige que la persona dueña del seguimiento sea humana y miembro de la sala al proponer y al ejecutar", async () => {
    await enable("seba");
    pendingCalls = [{ name: "followups.create", args: { kind: "task", roomId: tecnologiaId, title: "[roomy-test] Tarea a Julia", ownerId: t.seed.users.julia } }];
    const notMember = await seba.post("/roomy/me/messages", { text: "Asignale una tarea a Julia en Tecnología." });
    expect(notMember.statusCode).toBe(200);
    expect(notMember.json().message.body).toContain("not_found");
    expect(await t.db.query("SELECT 1 FROM desk_task WHERE title = '[roomy-test] Tarea a Julia'")).toHaveLength(0);
    expect((await listConfirmations(seba)).filter((item) => item.actionType === "followup.create")).toHaveLength(0);

    pendingCalls = [{ name: "followups.create", args: { kind: "task", roomId: formaId, title: "[roomy-test] Tarea a un agente", ownerId: t.seed.agents.clara } }];
    const agentOwner = await seba.post("/roomy/me/messages", { text: "Asignale una tarea a Clara." });
    expect(agentOwner.statusCode).toBe(200);
    expect(agentOwner.json().message.body).toContain("not_found");
    expect(await t.db.query("SELECT 1 FROM desk_task WHERE title = '[roomy-test] Tarea a un agente'")).toHaveLength(0);

    const created = await seba.post("/rooms", { name: "[roomy-test] Seguimiento membresía", description: "Sala para probar el dueño.", kind: "project" });
    expect(created.statusCode).toBe(201);
    const roomId = created.json().room.id as string;
    await seba.post(`/rooms/${roomId}/members`, { members: [{ type: "human", id: t.seed.users.julia, role: "editor" }] });
    pendingCalls = [{ name: "followups.create", args: { kind: "task", roomId, title: "[roomy-test] Seguimiento que pierde dueña", ownerId: t.seed.users.julia } }];
    expect((await seba.post("/roomy/me/messages", { text: "Dejá el seguimiento con Julia." })).statusCode).toBe(200);
    const confirmation = await pendingConfirmation(seba, "followup.create");
    await seba.delete(`/rooms/${roomId}/members/human/${t.seed.users.julia}`);
    expect((await seba.post(`/roomy/me/confirmations/${confirmation.id}/confirm`, { payloadHash: confirmation.payloadHash })).statusCode).toBe(200);
    const stale = await seba.post(`/roomy/me/confirmations/${confirmation.id}/execute`, { payloadHash: confirmation.payloadHash });
    expect(stale.statusCode).toBe(404);
    expect(stale.json()).toMatchObject({ error: { code: "not_found" } });
    expect(await t.db.query("SELECT 1 FROM desk_task WHERE title = '[roomy-test] Seguimiento que pierde dueña'")).toHaveLength(0);
    expect(await t.db.query("SELECT 1 FROM roomy_event WHERE title = '[roomy-test] Seguimiento que pierde dueña'")).toHaveLength(0);
  });
});

it.each(["classic","adaptive"] as const)("el handoff confirmado vuelve sólo al dueño, con estado del Director y sin duplicados (%s)", async mode => {
  const { runtimeOf } = await import("../src/modules/jobs/runtime.ts");
  const { triggerOf } = await import("../src/modules/agents/module.ts");
  const rt = runtimeOf(t.app.agora);
  if (mode === "adaptive") rt.env.directorPilot = {roomId:productoId, mode};
  await triggerOf(rt).pollOnce();
  await enable("seba");
  pendingCalls = [{ name: "handoffs.propose", args: { toRoomId: productoId, summary: "Prepará el borrador de producto" } }];
  expect((await seba.post("/roomy/me/messages", { text: "Pedile un borrador a Producto." })).statusCode).toBe(200);
  const c = await pendingConfirmation(seba, "handoff.propose");
  const response = await confirmAndExecute(seba, c.id, c.payloadHash);
  const source = response.json().result.handoff.message;
  expect(source.direction.role).toBe("handoff");
  await triggerOf(rt).pollOnce();
  await rt.queue.drain({ignoreDelay:true});
  await triggerOf(rt).pollOnce();
  const events = await t.db.query<{user_id:string;metadata:{phase:string;dispatch?:{state:string;requestId:string;roomId:string;taskId?:string;owner?:{kind:string;name:string};summary:string}}}>(
    "SELECT user_id,metadata FROM roomy_message WHERE metadata->>'sourceId'=$1 ORDER BY created_at", [source.id]);
  expect(events.map(e=>e.metadata.phase)).toEqual(["running","done"]);
  expect(events.every(e=>e.user_id===t.seed.users.seba)).toBe(true);
  const dispatched = events.at(-1)!.metadata.dispatch!;
  expect(dispatched).toMatchObject({ state: "done", roomId: productoId });
  expect(dispatched.requestId).toBeTruthy();
  if (mode === "classic") {
    expect(dispatched.taskId).toBeTruthy();
    expect(dispatched.owner?.kind).toBe("agent_specialist");
  }
  expect(dispatched.summary.length).toBeGreaterThan(0);
  const [handoffRow] = await t.db.query<{ status: string; result_summary: string; request_id: string }>(
    "SELECT status, result_summary, request_id FROM roomy_handoff WHERE message_id=$1", [source.id]);
  expect(handoffRow).toMatchObject({ status: "done", request_id: dispatched.requestId });
  expect(handoffRow!.result_summary.length).toBeGreaterThan(0);
  if (mode === "adaptive") {
    expect(await t.db.query("SELECT id FROM job WHERE payload->>'messageId'=$1 AND payload->>'directorMode'='adaptive'",[source.id])).toHaveLength(1);
    delete rt.env.directorPilot;
  }
  expect(await t.db.query("SELECT 1 FROM desk_task WHERE room_id=$1 AND owner_type='agent' AND title=$2", [productoId,"Prepará el borrador de producto"])).toHaveLength(1);
});

it("pide precisión antes de proponer un handoff ambiguo", async () => {
  const { runtimeOf } = await import("../src/modules/jobs/runtime.ts");
  const { triggerOf } = await import("../src/modules/agents/module.ts");
  const rt = runtimeOf(t.app.agora);
  await triggerOf(rt).pollOnce();
  await enable("seba");
  pendingCalls = [{ name: "handoffs.propose", args: { toRoomId: productoId, summary: "Pasá eso." } }];
  const response = await seba.post("/roomy/me/messages", { text: "Pasale eso a Producto." });
  expect(response.statusCode).toBe(200);
  expect(response.json().message.body).toContain("handoff_ambiguous");
  expect((await listConfirmations(seba)).filter((item) => item.actionType === "handoff.propose")).toHaveLength(0);
  expect(await t.db.query("SELECT 1 FROM roomy_handoff WHERE summary = 'Pasá eso.'")).toHaveLength(0);
});

it("al alcanzar max_cost avisa a la sala y a Roomy sin delegar", async () => {
  const { runtimeOf } = await import("../src/modules/jobs/runtime.ts");
  const { triggerOf } = await import("../src/modules/agents/module.ts");
  const rt = runtimeOf(t.app.agora);
  await triggerOf(rt).pollOnce();
  await enable("seba");
  await t.db.query("UPDATE room SET max_cost=0 WHERE id=$1", [productoId]);
  try {
    pendingCalls = [{ name: "handoffs.propose", args: { toRoomId: productoId, summary: "Prepará otra propuesta" } }];
    await seba.post("/roomy/me/messages", { text: "Pedile otra propuesta a Producto." });
    const c = await pendingConfirmation(seba, "handoff.propose");
    const result = await confirmAndExecute(seba, c.id, c.payloadHash);
    const id = result.json().result.handoff.message.id;
    await triggerOf(rt).pollOnce();
    await triggerOf(rt).pollOnce();
    expect(await t.db.query("SELECT id FROM job WHERE payload->>'messageId'=$1", [id])).toHaveLength(0);
    expect(await t.db.query("SELECT id FROM message WHERE reply_to=$1 AND direction->>'phase'='budget'", [id])).toHaveLength(1);
    expect(await t.db.query("SELECT user_id FROM roomy_message WHERE metadata->>'sourceId'=$1 AND metadata->>'phase'='budget'", [id]))
      .toEqual([{ user_id:t.seed.users.seba }]);
  } finally { await t.db.query("UPDATE room SET max_cost=NULL WHERE id=$1", [productoId]); }
});
