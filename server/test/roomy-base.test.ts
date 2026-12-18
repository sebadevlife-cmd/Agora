import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { listTools } from "../src/modules/tools/registry.ts";
import { recordUsage } from "../src/modules/llm/usage.ts";
import {
  addMemory,
  appendMessage,
  confirmationHash,
  consumeConfirmation,
  decideConfirmation,
  ensureThread,
  finishRoomyAction,
  forgetAllMemory,
  forgetMemory,
  getMe,
  listMemory,
  listOwnActions,
  listThreadMessages,
  proposeConfirmation,
  recordRoomyAction,
  recordWakeIntent,
  requireRoomyFeature
} from "../src/modules/roomy/service.ts";
import { createTestContext, type ApiClient, type TestContext } from "./helpers.ts";

let t: TestContext;
let sebaCookie: string;
let juliaCookie: string;
let valeCookie: string;
let seba: ApiClient;
let julia: ApiClient;
let vale: ApiClient;
let roomId: string;

const putAs = (cookie: string, url: string, payload: unknown) =>
  t.app.inject({ method: "PUT", url: `/api/v1${url}`, payload: payload as object, headers: { cookie } });

beforeAll(async () => {
  t = await createTestContext();
  roomId = t.seed.rooms.forma!;
  sebaCookie = await t.login("seba");
  juliaCookie = await t.login("julia");
  valeCookie = await t.login("vale");
  seba = t.as(sebaCookie);
  julia = t.as(juliaCookie);
  vale = t.as(valeCookie);
}, 60_000);

afterAll(async () => {
  await t.close();
});

beforeEach(async () => {
  await t.db.query("DELETE FROM llm_usage WHERE roomy_owner_user_id IS NOT NULL");
  await t.db.query("DELETE FROM roomy_wake");
  await t.db.query("DELETE FROM roomy_action");
  await t.db.query("DELETE FROM roomy_confirmation");
  await t.db.query("DELETE FROM roomy_memory");
  await t.db.query("DELETE FROM roomy_message");
  await t.db.query("DELETE FROM roomy_thread");
  await t.db.query("DELETE FROM roomy_feature_switch");
  await t.db.query("DELETE FROM roomy_profile");
  await t.db.query("DELETE FROM roomy_config");
});

describe("Roomy etapa 1: identidad, interruptores y datos base", () => {
  it("arranca apagado, con un hilo único por persona y sin capacidades activas", async () => {
    const first = await seba.get("/roomy/me");
    expect(first.statusCode).toBe(200);
    expect(first.json().profile.enabled).toBe(false);
    expect(first.json().settings).toMatchObject({
      name: "Roomy",
      locale: "es-AR",
      hourlyReplyLimit: 40,
      dailyCostLimitUsd: 1,
      hourlyWakeLimit: 5
    });
    expect(first.json().settings.tone).toContain("cálido");
    expect(first.json().features).toEqual({ read: false, create: false, room_write: false, wake: false });
    expect(first.json().orgEnabled).toBe(false);

    const second = await seba.get("/roomy/me");
    expect(second.json().thread.id).toBe(first.json().thread.id);
    const rows = await t.db.query<{ count: string }>("SELECT count(*) AS count FROM roomy_thread WHERE org_id = $1 AND user_id = $2", [t.seed.orgId, t.seed.users.seba!]);
    expect(Number(rows[0]!.count)).toBe(1);

    const admin = await seba.get("/roomy/admin/config");
    expect(admin.statusCode).toBe(200);
    expect(admin.json().config.enabled).toBe(false);
    expect(admin.json().features).toEqual({ read: false, create: false, room_write: false, wake: false });

    await expect(requireRoomyFeature(t.db, t.actor("seba"), "read")).rejects.toMatchObject({ code: "roomy_disabled" });
    expect(listTools().filter((tool) => tool.id.startsWith("roomy."))).toEqual([]);

    const empty = await seba.get("/roomy/me/actions");
    expect(empty.json().actions).toEqual([]);
  });

  it("exige interruptores de organización y persona, y no deja administrar a un miembro ni a otra organización", async () => {
    const config = await putAs(sebaCookie, "/roomy/admin/config", {
      enabled: true,
      defaultName: "Romy",
      defaultTone: "Tono de la instancia",
      features: { read: true }
    });
    expect(config.statusCode).toBe(200);
    expect(config.json().features.read).toBe(true);

    expect((await julia.get("/roomy/me")).json().settings).toMatchObject({ name: "Romy", tone: "Tono de la instancia" });
    expect((await julia.get("/roomy/me")).json().features.read).toBe(false);

    const grantJulia = await putAs(sebaCookie, `/roomy/admin/users/${t.seed.users.julia}`, {
      enabled: true,
      features: { read: true, wake: true }
    });
    expect(grantJulia.statusCode).toBe(200);
    expect(grantJulia.json().user.features).toMatchObject({ read: true, wake: true, create: false });
    expect((await julia.get("/roomy/me")).json().features).toEqual({ read: true, create: false, room_write: false, wake: false });
    await expect(requireRoomyFeature(t.db, t.actor("julia"), "read")).resolves.toBeUndefined();
    await expect(requireRoomyFeature(t.db, t.actor("julia"), "wake")).rejects.toMatchObject({ code: "roomy_feature_disabled" });

    expect((await seba.get("/roomy/me")).json().features.read).toBe(false);
    await putAs(sebaCookie, `/roomy/admin/users/${t.seed.users.seba}`, { enabled: true, features: { read: true, wake: true } });
    expect((await seba.get("/roomy/me")).json().features.read).toBe(true);

    await putAs(sebaCookie, "/roomy/admin/config", { features: { read: false } });
    expect((await seba.get("/roomy/me")).json().features.read).toBe(false);
    expect((await julia.get("/roomy/me")).json().features.read).toBe(false);

    expect((await julia.get("/roomy/admin/config")).statusCode).toBe(403);
    expect((await putAs(juliaCookie, "/roomy/admin/config", { enabled: false })).statusCode).toBe(403);
    expect((await putAs(sebaCookie, `/roomy/admin/users/${t.seed.users.ana}`, { enabled: true })).statusCode).toBe(404);
    await expect(requireRoomyFeature(t.db, t.actor("clara"), "read")).rejects.toMatchObject({ statusCode: 403 });
  });

  it("permite nombre y tono propios sin cambiar los de otra persona", async () => {
    const own = await putAs(sebaCookie, "/roomy/me", { nameOverride: "Robi", toneOverride: "Directo, sin vueltas" });
    expect(own.statusCode).toBe(200);
    expect(own.json().settings).toMatchObject({ name: "Robi", tone: "Directo, sin vueltas" });
    expect((await julia.get("/roomy/me")).json().settings.name).toBe("Roomy");

    await putAs(sebaCookie, "/roomy/admin/config", { defaultName: "Romy", defaultTone: "Tono nuevo" });
    expect((await seba.get("/roomy/me")).json().settings.name).toBe("Robi");
    expect((await julia.get("/roomy/me")).json().settings).toMatchObject({ name: "Romy", tone: "Tono nuevo" });

    const reset = await putAs(sebaCookie, "/roomy/me", { nameOverride: null });
    expect(reset.json().settings.name).toBe("Romy");
  });

  it("guarda memoria sólo para su dueño, rechaza credenciales y olvida a pedido", async () => {
    const created = await seba.post("/roomy/me/memory", { kind: "preference", content: "Prefiero resúmenes cortos." });
    expect(created.statusCode).toBe(201);
    const mine = created.json().memory;
    const other = await julia.post("/roomy/me/memory", { kind: "fact", content: "Trabajo con Julia." });
    expect(other.statusCode).toBe(201);

    expect((await seba.get("/roomy/me/memory")).json().memories.map((m: { id: string }) => m.id)).toEqual([mine.id]);
    expect((await julia.get("/roomy/me/memory")).json().memories.map((m: { id: string }) => m.id)).toEqual([other.json().memory.id]);

    expect((await seba.delete(`/roomy/me/memory/${other.json().memory.id}`)).statusCode).toBe(404);
    expect((await julia.get("/roomy/me/memory")).json().memories).toHaveLength(1);

    const secret = await seba.post("/roomy/me/memory", { kind: "fact", content: "api_key=sk_live_1234567890abcdef" });
    expect(secret.statusCode).toBe(400);
    expect(secret.json()).toMatchObject({ error: { code: "memory_secret_rejected" } });
    await expect(addMemory(t.db, t.actor("seba"), { kind: "fact", content: "-----BEGIN PRIVATE KEY-----" })).rejects.toMatchObject({ code: "memory_secret_rejected" });

    const forgotten = await seba.delete("/roomy/me/memory");
    expect(forgotten.statusCode).toBe(200);
    expect(forgotten.json().deleted).toBe(1);
    expect((await seba.get("/roomy/me/memory")).json().memories).toEqual([]);
    expect((await julia.get("/roomy/me/memory")).json().memories).toHaveLength(1);

    expect((await seba.delete(`/roomy/me/memory/${other.json().memory.id}`)).statusCode).toBe(404);
    await expect(forgetMemory(t.db, t.actor("julia"), "00000000-0000-0000-0000-000000000000")).rejects.toMatchObject({ statusCode: 404 });
    expect(await listMemory(t.db, t.actor("julia"))).toHaveLength(1);
    expect(await forgetAllMemory(t.db, t.actor("julia"))).toBe(1);
  });

  it("separa los hilos y sólo adjunta una sala que el dueño puede ver", async () => {
    const sebaThread = (await seba.get("/roomy/me")).json().thread.id as string;
    const juliaThread = (await julia.get("/roomy/me")).json().thread.id as string;
    expect(sebaThread).not.toBe(juliaThread);
    expect((await ensureThread(t.db, t.seed.orgId, t.seed.users.seba!)).id).toBe(sebaThread);

    const turnId = "11111111-1111-4111-8111-111111111111";
    await appendMessage(t.db, t.actor("seba"), { role: "user", body: "Hola Roomy", turnId, contextRoomId: roomId });
    await appendMessage(t.db, t.actor("seba"), { role: "assistant", body: "Hola. ¿En qué te ayudo?", turnId, contextRoomId: roomId });
    expect((await seba.get("/roomy/me/thread")).json().messages).toHaveLength(2);
    expect((await julia.get("/roomy/me/thread")).json().messages).toEqual([]);

    await expect(appendMessage(t.db, t.actor("vale"), { role: "user", body: "No debería entrar", contextRoomId: roomId })).rejects.toMatchObject({ statusCode: 404 });
    await expect(listThreadMessages(t.db, t.actor("julia"))).resolves.toMatchObject({ messages: [] });
    expect((await seba.get("/roomy/me/thread?limit=1")).json().messages.map((m: { role: string }) => m.role)).toEqual(["assistant"]);
  });

  it("ata la confirmación al contenido, al dueño y a un solo uso", async () => {
    const payload = { roomId, text: "Hola a todos" };
    const deadline = new Date(Date.now() + 10 * 60_000);
    const proposed = await t.db.tx((q) => proposeConfirmation(q, t.actor("seba"), {
      actionType: "send_message",
      targetRoomId: roomId,
      summary: "Mandar «Hola a todos» a Forma",
      payload,
      expiresAt: deadline
    }));
    expect(proposed.status).toBe("pending");
    expect(proposed.payloadHash).toBe(confirmationHash({ text: "Hola a todos", roomId }));
    expect(proposed.payloadHash).toMatch(/^[0-9a-f]{64}$/);

    await expect(t.db.tx((q) => decideConfirmation(q, t.actor("seba"), proposed.id, "confirm", confirmationHash({ roomId, text: "Otro texto" }))))
      .rejects.toMatchObject({ code: "confirmation_changed" });

    await expect(t.db.tx((q) => decideConfirmation(q, t.actor("julia"), proposed.id, "confirm", proposed.payloadHash))).rejects.toMatchObject({ statusCode: 404 });

    const confirmed = await t.db.tx((q) => decideConfirmation(q, t.actor("seba"), proposed.id, "confirm", proposed.payloadHash));
    expect(confirmed.status).toBe("confirmed");
    await expect(t.db.tx((q) => decideConfirmation(q, t.actor("seba"), proposed.id, "cancel"))).rejects.toMatchObject({ code: "confirmation_not_pending" });
    const used = await t.db.tx((q) => consumeConfirmation(q, t.actor("seba"), proposed.id, confirmationHash(payload)));
    expect(used.status).toBe("consumed");
    await expect(t.db.tx((q) => consumeConfirmation(q, t.actor("seba"), proposed.id, confirmationHash(payload)))).rejects.toMatchObject({ code: "confirmation_not_confirmed" });

    const expired = await t.db.tx((q) => proposeConfirmation(q, t.actor("seba"), {
      actionType: "wake_agent", targetRoomId: roomId, summary: "Despertar a Clara", payload: { agentId: t.seed.agents.clara }, expiresAt: deadline
    }));
    await t.db.query("UPDATE roomy_confirmation SET expires_at = now() - interval '1 minute' WHERE id = $1", [expired.id]);
    await expect(t.db.tx((q) => decideConfirmation(q, t.actor("seba"), expired.id, "confirm", expired.payloadHash))).rejects.toMatchObject({ code: "confirmation_expired" });

    const cancelled = await t.db.tx((q) => proposeConfirmation(q, t.actor("seba"), {
      actionType: "send_message", targetRoomId: roomId, summary: "Otro mensaje", payload: { roomId, text: "Otro" }, expiresAt: deadline
    }));
    expect((await t.db.tx((q) => decideConfirmation(q, t.actor("seba"), cancelled.id, "cancel"))).status).toBe("cancelled");
  });

  it("registra acciones idempotentes en nombre del dueño y despertares sin crear trabajos ni cadenas", async () => {
    const first = await t.db.tx((q) => recordRoomyAction(q, t.actor("seba"), {
      requestKey: "turno-1:borrador", actionType: "draft_message", targetRoomId: roomId, summary: "Redactar mensaje", args: { text: "Hola" }
    }));
    expect(first).toMatchObject({ actor: "roomy", onBehalfOfUserId: t.seed.users.seba, status: "proposed" });
    const repeated = await t.db.tx((q) => recordRoomyAction(q, t.actor("seba"), {
      requestKey: "turno-1:borrador", actionType: "draft_message", targetRoomId: roomId, summary: "Redactar mensaje", args: { text: "Hola" }
    }));
    expect(repeated.id).toBe(first.id);
    await expect(t.db.tx((q) => recordRoomyAction(q, t.actor("seba"), {
      requestKey: "turno-1:borrador", actionType: "draft_message", targetRoomId: roomId, summary: "Redactar mensaje", args: { text: "Otro texto" }
    }))).rejects.toMatchObject({ code: "action_idempotency_conflict" });
    const juliaAction = await t.db.tx((q) => recordRoomyAction(q, t.actor("julia"), {
      requestKey: "turno-1:borrador", actionType: "draft_message", summary: "Redactar mensaje", args: { text: "Hola" }
    }));
    expect(juliaAction.id).not.toBe(first.id);

    await expect(t.db.tx((q) => finishRoomyAction(q, t.actor("julia"), first.id, { status: "executed" }))).rejects.toMatchObject({ statusCode: 404 });
    const finished = await t.db.tx((q) => finishRoomyAction(q, t.actor("seba"), first.id, { status: "executed", resultSummary: "Borrador listo", costUsd: 0.0123 }));
    expect(finished).toMatchObject({ status: "executed", resultSummary: "Borrador listo", costUsd: 0.0123 });
    await expect(t.db.tx((q) => finishRoomyAction(q, t.actor("seba"), first.id, { status: "failed" }))).rejects.toMatchObject({ code: "action_already_finished" });

    const own = await seba.get("/roomy/me/actions");
    expect(own.json().actions.map((a: { id: string }) => a.id)).toEqual([first.id]);
    expect((await julia.get("/roomy/me/actions")).json().actions.map((a: { id: string }) => a.id)).toEqual([juliaAction.id]);
    const admin = await seba.get(`/roomy/admin/actions?userId=${t.seed.users.seba}`);
    expect(admin.json().actions.map((a: { id: string }) => a.id)).toEqual([first.id]);
    expect((await julia.get("/roomy/admin/actions")).statusCode).toBe(403);

    const threadId = (await seba.get("/roomy/me")).json().thread.id as string;
    const jobsBefore = Number((await t.db.query<{ count: string }>("SELECT count(*) AS count FROM job"))[0]!.count);
    const wake = await t.db.tx((q) => recordWakeIntent(q, t.actor("seba"), {
      actionId: first.id, roomId, agentId: t.seed.agents.clara!, reason: "Retomar la revisión del copy", estimatedCostUsd: 0.08, idempotencyKey: "despertar-1"
    }));
    expect(wake).toMatchObject({ status: "proposed", depth: 1, jobId: null, ownerUserId: t.seed.users.seba, estimatedCostUsd: 0.08 });
    const again = await t.db.tx((q) => recordWakeIntent(q, t.actor("seba"), {
      actionId: first.id, roomId, agentId: t.seed.agents.clara!, reason: "Retomar la revisión del copy", estimatedCostUsd: 0.08, idempotencyKey: "despertar-1"
    }));
    expect(again.id).toBe(wake.id);
    await expect(t.db.tx((q) => recordWakeIntent(q, t.actor("seba"), {
      actionId: first.id, roomId, agentId: t.seed.agents.clara!, reason: "Otro motivo", estimatedCostUsd: 0.5, idempotencyKey: "despertar-1"
    }))).rejects.toMatchObject({ code: "wake_idempotency_conflict" });
    const jobsAfter = Number((await t.db.query<{ count: string }>("SELECT count(*) AS count FROM job"))[0]!.count);
    expect(jobsAfter).toBe(jobsBefore);

    await expect(t.db.tx((q) => recordWakeIntent(q, t.actor("julia"), {
      actionId: juliaAction.id, roomId, agentId: t.seed.agents.clara!, reason: "Choque de clave", estimatedCostUsd: 0.1, idempotencyKey: "despertar-1"
    }))).rejects.toMatchObject({ code: "wake_idempotency_conflict" });

    await expect(t.db.query(
      `INSERT INTO roomy_wake (id, org_id, owner_user_id, action_id, thread_id, room_id, agent_id, reason, depth, idempotency_key)
       VALUES ('22222222-2222-4222-8222-222222222222', $1, $2, $3, $4, $5, $6, 'Cadena prohibida', 2, 'cadena-1')`,
      [t.seed.orgId, t.seed.users.seba, first.id, threadId, roomId, t.seed.agents.clara]
    )).rejects.toThrow();

    expect((await listOwnActions(t.db, t.actor("seba"))).map((a) => a.id)).toEqual([first.id]);
  });

  it("atribuye cada llamada de Roomy a su dueño una sola vez y muestra el gasto propio", async () => {
    const owner = t.seed.users.seba!;
    const base = {
      orgId: t.seed.orgId, roomId: null, agentId: null, jobId: null,
      providerId: "prueba", providerKind: "test", providerName: "Proveedor de prueba", locality: "in_process" as const,
      model: "modelo-de-prueba", taskType: "general", operation: "chat" as const, status: "ok" as const,
      errorKind: null, inputTokens: 100, outputTokens: 50, latencyMs: 120, fallbackIndex: 0, pseudonymized: false,
      roomyOwnerUserId: owner, roomyTurnId: "33333333-3333-4333-8333-333333333333", roomyActionId: null, roomyPurpose: "reply"
    };
    await recordUsage(t.db, { ...base, costUsd: 0.25 });
    await recordUsage(t.db, { ...base, costUsd: 0.3, roomyPurpose: "status" });

    const usage = (await seba.get("/roomy/me/usage")).json().usage;
    expect(usage).toMatchObject({ calls: 2, errors: 0, todayCalls: 2, lastHourCalls: 2, lastHourReplies: 0 });
    expect(usage.costUsd).toBeCloseTo(0.55, 6);
    expect(usage.todayCostUsd).toBeCloseTo(0.55, 6);
    expect(usage.limits).toMatchObject({ hourlyReplyLimit: 40, dailyCostLimitUsd: 1, hourlyWakeLimit: 5, remainingHourlyReplies: 40 });
    expect(usage.limits.remainingDailyUsd).toBeCloseTo(0.45, 6);
    expect((await julia.get("/roomy/me/usage")).json().usage).toMatchObject({ calls: 0, costUsd: 0, todayCostUsd: 0 });

    await putAs(sebaCookie, "/roomy/admin/config", { hourlyReplyLimit: 2, dailyCostLimitUsd: 0.5, hourlyWakeLimit: 0 });
    const tight = (await seba.get("/roomy/me/usage")).json().usage;
    expect(tight.limits).toMatchObject({ remainingHourlyReplies: 2, remainingDailyUsd: 0, hourlyWakeLimit: 0 });

    const stored = await t.db.query<{ count: string }>("SELECT count(*) AS count FROM llm_usage WHERE org_id = $1 AND roomy_owner_user_id = $2", [t.seed.orgId, owner]);
    expect(Number(stored[0]!.count)).toBe(2);
  });
});
