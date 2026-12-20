import type { ServerResponse } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { triggerOf } from "../src/modules/agents/module.ts";
import { runtimeOf, type Runtime } from "../src/modules/jobs/runtime.ts";
import { complete } from "../src/modules/llm/gateway.ts";
import { createTestContext, type TestContext } from "./helpers.ts";
import { json, mockServer, sse, type MockRequest, type MockServer } from "./llm-mock.ts";
import { client, type RuntimeClient } from "./runtime-support.ts";

let t: TestContext;
let rt: Runtime;
let seba: RuntimeClient;
let julia: RuntimeClient;
let web: string;
let teo: string;
let cloud: MockServer;
let limited: MockServer;
let local: MockServer;
let keySeq = 0;
const SECRET = "sk-nube-SECRETO-987";
const EMAIL = "lucia.perez@proveedor.es";

/** Responde como un OpenAI-compatible: SSE si el pedido es streaming, JSON si no. */
function answer(req: MockRequest, res: ServerResponse, text: string, toolCall?: { name: string; args: unknown }) {
  if (req.body?.stream) {
    const chunks = text ? text.match(/.{1,6}/gs)!.map((piece) => ({ choices: [{ index: 0, delta: { content: piece } }] })) : [];
    const call = toolCall
      ? [{ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: toolCall.name, arguments: JSON.stringify(toolCall.args) } }] }, finish_reason: "tool_calls" }] }]
      : [{ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }];
    return sse(res, [...chunks, ...call, { choices: [], usage: { prompt_tokens: 12, completion_tokens: 5 } }]);
  }
  return json(res, 200, {
    choices: [{ index: 0, message: { role: "assistant", content: text, ...(toolCall ? { tool_calls: [{ id: "call_1", type: "function", function: { name: toolCall.name, arguments: JSON.stringify(toolCall.args) } }] } : {}) }, finish_reason: "stop" }],
    usage: { prompt_tokens: 12, completion_tokens: 5 }
  });
}

const chatRequests = (server: MockServer) => server.requests.filter((req) => req.path.endsWith("/chat/completions"));

async function say(text: string) {
  const res = await seba.post(`/rooms/${web}/messages`, { text }, { "idempotency-key": `llm-${++keySeq}` });
  expect(res.statusCode).toBe(201);
  await triggerOf(rt).pollOnce();
  await rt.queue.drain();
}

async function lastJob() {
  const [job] = await t.db.query<{ status: string; result: any; error: any }>(
    "SELECT status, result, error FROM job WHERE kind = 'agent.reply' ORDER BY created_at DESC LIMIT 1"
  );
  return job!;
}

async function routing(config: Record<string, unknown>) {
  const res = await seba.put("/model-routing", config);
  expect(res.statusCode).toBe(200);
}

beforeAll(async () => {
  t = await createTestContext();
  rt = runtimeOf(t.app.agora);
  seba = client(t.app, await t.login("seba"));
  julia = client(t.app, await t.login("julia"));
  web = t.seed.rooms.web!;
  teo = t.seed.agents.teo!;
  await triggerOf(rt).pollOnce();
  cloud = await mockServer((req, res) => {
    if (req.path === "/v1/models") return json(res, 200, { object: "list", data: [{ id: "nube-1", owned_by: "mock" }, { id: "nube-embed", owned_by: "mock" }] });
    const last = req.body.messages.at(-1);
    if (last.role === "tool") return answer(req, res, "Listo, avisé en la sala.");
    if (/avisá/i.test(JSON.stringify(last.content))) return answer(req, res, "", { name: "room__post_message", args: { text: "Aviso: reunión a las 10" } });
    return answer(req, res, "Respuesta desde la nube.");
  });
  limited = await mockServer((req, res) => json(res, 429, { error: { message: "Rate limit" } }, { "retry-after": "1" }));
  local = await mockServer((req, res) => {
    if (req.path === "/api/tags") return json(res, 200, { models: [{ name: "llama3.2" }] });
    if (req.path === "/v1/models") return json(res, 200, { data: [{ id: "llama3.2" }] });
    return answer(req, res, "Respuesta local.");
  });
});

afterAll(async () => {
  await Promise.all([cloud?.close(), limited?.close(), local?.close()]);
  await t.close();
});

describe("API de proveedores de modelos", () => {
  let cloudId: string;

  it("sólo la administración crea proveedores; la credencial va a la bóveda y nunca vuelve", async () => {
    const body = { kind: "openai_compatible", name: "Nube Mock", baseUrl: `${cloud.url}/v1`, locality: "cloud", apiKey: SECRET, defaults: { model: "nube-1" } };
    expect((await julia.post("/model-providers", body)).statusCode).toBe(403);
    const created = await seba.post("/model-providers", body);
    expect(created.statusCode).toBe(201);
    expect(created.body).not.toContain(SECRET);
    expect(created.json().provider).toMatchObject({ kind: "openai_compatible", name: "Nube Mock", locality: "cloud", hasCredential: true, secretName: "llm-nube-mock", source: "db" });
    cloudId = created.json().provider.id;

    expect((await seba.post("/model-providers", { kind: "openai", name: "Mal", options: { apiKey: "x" } })).statusCode).toBe(400);
    expect((await seba.post("/model-providers", { kind: "no-existe" })).statusCode).toBe(400);
    expect((await seba.post("/model-providers", body)).statusCode).toBe(409);

    const listed = await julia.get("/model-providers");
    expect(listed.statusCode).toBe(200);
    expect(listed.body).not.toContain(SECRET);
    expect(listed.json().providers.some((p: { id: string }) => p.id === cloudId)).toBe(true);
    const secrets = await seba.get("/secrets");
    expect(secrets.body).not.toContain(SECRET);
  });

  it("probar la conexión lista los modelos y guarda el resultado", async () => {
    const res = await seba.post(`/model-providers/${cloudId}/test`, {});
    expect(res.statusCode).toBe(200);
    expect(res.json().result).toMatchObject({ ok: true, models: [{ id: "nube-1" }, { id: "nube-embed" }] });
    expect(cloud.requests.find((r) => r.path === "/v1/models")!.headers.authorization).toBe(`Bearer ${SECRET}`);
    const provider = (await seba.get(`/model-providers/${cloudId}`)).json().provider;
    expect(provider.lastTest).toMatchObject({ ok: true, models: 2 });
    expect(provider.discoveredModels.map((m: { id: string }) => m.id)).toEqual(["nube-1", "nube-embed"]);
    expect((await julia.post(`/model-providers/${cloudId}/test`, {})).statusCode).toBe(403);
  });

  it("Detectar modelos locales encuentra Ollama y lo guarda", async () => {
    const res = await seba.post("/model-providers/discover-local", { hosts: [`127.0.0.1:${local.port}`], save: true });
    expect(res.statusCode).toBe(200);
    const { found, saved } = res.json();
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ kind: "ollama", locality: "local", models: [{ id: "llama3.2" }] });
    expect(saved[0]).toMatchObject({ kind: "ollama", locality: "local", baseUrl: `${local.url}/v1`, defaults: { model: "llama3.2" } });
    const again = (await seba.post("/model-providers/discover-local", { hosts: [`127.0.0.1:${local.port}`], save: true })).json();
    expect(again.saved[0].id).toBe(saved[0].id);
    const renamed = await seba.put(`/model-providers/${saved[0].id}`, { name: "Local Mock" });
    expect(renamed.json().provider.name).toBe("Local Mock");
    expect((await julia.post("/model-providers/discover-local", {})).statusCode).toBe(403);
  });

  it("catálogo con capacidades y precios; ajustes por organización", async () => {
    const res = await julia.get("/models?kind=deepseek");
    expect(res.statusCode).toBe(200);
    const flash = res.json().models.find((m: { id: string }) => m.id === "deepseek-flash");
    expect(flash).toMatchObject({ kind: "deepseek", type: "chat", capabilities: { tools: true }, pricing: { input: expect.any(Number) }, available: false });
    expect((await julia.put("/models", { kind: "openai_compatible", id: "nube-1", pricing: { input: 1000, output: 1000 } })).statusCode).toBe(403);
    expect((await seba.put("/models", { kind: "openai_compatible", id: "nube-1", pricing: { input: 1000, output: 1000 } })).statusCode).toBe(200);
    expect((await seba.put("/models", { kind: "openai_compatible", id: "sin-tools", capabilities: { tools: false } })).statusCode).toBe(200);
    const mine = (await seba.get("/models?kind=openai_compatible")).json().models;
    expect(mine.find((m: { id: string }) => m.id === "nube-1")).toMatchObject({ pricing: { input: 1000, output: 1000 }, available: true, ref: "Nube Mock/nube-1" });
    expect(mine.find((m: { id: string }) => m.id === "sin-tools")).toMatchObject({ capabilities: { tools: false }, source: "custom" });
  });

  it("ruteo: validación, versión y lectura", async () => {
    expect((await seba.put("/model-routing", { taskTypes: { inventado: "rules" } })).statusCode).toBe(400);
    expect((await julia.put("/model-routing", { defaultModel: "rules" })).statusCode).toBe(403);
    const saved = await seba.put("/model-routing", { routing: { defaultModel: "rules" }, version: 0 });
    expect(saved.statusCode).toBe(200);
    expect((await seba.put("/model-routing", { routing: { defaultModel: "rules" }, version: 0 })).statusCode).toBe(409);
    expect((await julia.get("/model-routing")).json()).toMatchObject({ config: { defaultModel: "rules", policy: { localPii: "pseudonymize" } } });
  });
});

describe("gateway en el runtime de agentes", () => {
  it("rules sigue siendo el default sin conexión", async () => {
    await say("Hola Teo, ¿cómo va?");
    expect((await lastJob()).result).toMatchObject({ provider: "rules", locality: "in_process", fallbackFrom: null });
  });

  it("modelo por agente (conexión/modelo): streaming con deltas, tool calling de ida y vuelta, uso registrado", async () => {
    (rt.env as { streamThrottleMs: number }).streamThrottleMs = 0;
    const put = await seba.put(`/rooms/${web}/agents/${teo}/config`, { model: "Nube Mock/nube-1" });
    expect(put.statusCode).toBe(200);
    cloud.requests.length = 0;
    await say("Teo, avisá en la sala que la reunión es a las 10");
    const job = await lastJob();
    expect(job.status).toBe("succeeded");
    expect(job.result).toMatchObject({ provider: expect.any(String), providerKind: "openai_compatible", locality: "cloud", model: "nube-1", text: "Listo, avisé en la sala." });
    expect(job.result.toolCalls).toEqual([{ name: "room.post_message", ok: true }]);
    const calls = chatRequests(cloud);
    expect(calls).toHaveLength(2);
    expect(calls[0]!.body.stream).toBe(true);
    expect(calls[0]!.body.tools.map((tool: { function: { name: string } }) => tool.function.name)).toContain("room__post_message");
    expect(calls[1]!.body.messages.at(-1)).toMatchObject({ role: "tool", tool_call_id: "call_1" });

    const progress = await t.db.query<{ payload: any }>(
      "SELECT payload FROM event_outbox WHERE type = 'agent.job_progress' AND payload->'job'->'progress'->>'message' = 'Escribiendo' ORDER BY id"
    );
    expect(progress.length).toBeGreaterThan(1);
    const deltas = progress.map((row) => row.payload.job.progress.delta).join("");
    expect(deltas).toBe("Listo, avisé en la sala.");
    expect(progress.at(-1)!.payload.job.progress.text).toBe("Listo, avisé en la sala.");

    const usage = await t.db.query<{ status: string; model: string; input_tokens: number; output_tokens: number; cost_usd: string; agent_id: string; room_id: string; pseudonymized: boolean }>(
      "SELECT * FROM llm_usage WHERE model = 'nube-1' ORDER BY created_at"
    );
    expect(usage).toHaveLength(2);
    expect(usage[0]).toMatchObject({ status: "ok", input_tokens: 12, output_tokens: 5, agent_id: teo, room_id: web, pseudonymized: true });
    expect(Number(usage[0]!.cost_usd)).toBeCloseTo((12 * 1000 + 5 * 1000) / 1e6, 6);
  });

  it("PII: siempre seudonimizada hacia la nube; en local según la política de la organización", async () => {
    cloud.requests.length = 0;
    await say(`Contacto del proveedor: ${EMAIL}`);
    expect(chatRequests(cloud).length).toBeGreaterThan(0);
    for (const req of chatRequests(cloud)) expect(req.raw).not.toContain(EMAIL);
    expect(chatRequests(cloud)[0]!.raw).toContain("⟦EMAIL_1⟧");

    await seba.put(`/rooms/${web}/agents/${teo}/config`, { model: "Local Mock/llama3.2" });
    local.requests.length = 0;
    await say(`Otro contacto: ${EMAIL}`);
    expect((await lastJob()).result).toMatchObject({ locality: "local" });
    expect(chatRequests(local)[0]!.raw).not.toContain(EMAIL);

    await routing({ policy: { localPii: "bypass" } });
    local.requests.length = 0;
    await say(`Último contacto: ${EMAIL}`);
    expect(chatRequests(local)[0]!.raw).toContain(EMAIL);
    expect((await lastJob()).result.pseudonymized).toBe(0);
    await routing({});
  });

  it("capacidades: un modelo sin tools se saltea cuando el agente las necesita", async () => {
    await routing({ profiles: { "solo-texto": { primary: "Nube Mock/sin-tools", fallbacks: ["Nube Mock/nube-1"] } }, agents: { [teo]: { default: "solo-texto" } } });
    cloud.requests.length = 0;
    await say("Teo, ¿qué opinás?");
    const job = await lastJob();
    expect(job.result).toMatchObject({ model: "nube-1", fallbackFrom: "Nube Mock/sin-tools" });
    expect(chatRequests(cloud).every((req) => req.body.model === "nube-1")).toBe(true);
  });

  it("fallback en cadena ante un 429: registra el error y responde con el siguiente", async () => {
    const created = await seba.post("/model-providers", { kind: "openai_compatible", name: "Nube Limitada", baseUrl: `${limited.url}/v1`, locality: "cloud", apiKey: "sk-lim" });
    expect(created.statusCode).toBe(201);
    await routing({ profiles: { principal: { primary: "Nube Limitada/m1", fallbacks: ["Nube Mock/nube-1"] } }, agents: { [teo]: { default: "principal" } } });
    await say("Teo, ¿cómo seguimos?");
    const job = await lastJob();
    expect(job.status).toBe("succeeded");
    expect(job.result).toMatchObject({ model: "nube-1", fallbackFrom: "Nube Limitada/m1", text: "Respuesta desde la nube." });
    expect(limited.requests.length).toBeGreaterThan(0);
    const [error] = await t.db.query<{ status: string; error_kind: string; fallback_index: number }>(
      "SELECT status, error_kind, fallback_index FROM llm_usage WHERE model = 'm1' ORDER BY created_at DESC LIMIT 1"
    );
    expect(error).toMatchObject({ status: "error", error_kind: "rate_limit", fallback_index: 0 });
    const [ok] = await t.db.query<{ fallback_index: number }>("SELECT fallback_index FROM llm_usage WHERE model = 'nube-1' ORDER BY created_at DESC LIMIT 1");
    expect(ok!.fallback_index).toBe(1);
  });

  it("conserva el respaldo durante el turno posterior a una herramienta", async () => {
    const before = chatRequests(limited).length;
    await say("Teo, avisá en la sala que la reunión es a las 10");
    expect(await lastJob()).toMatchObject({
      status: "succeeded",
      result: { model: "nube-1", text: "Listo, avisé en la sala.", fallbackFrom: "Nube Limitada/m1" }
    });
    expect(chatRequests(limited)).toHaveLength(before + 1);
  });

  it("si toda la cadena falla con 429, el trabajo se reintenta respetando retry-after", async () => {
    await routing({ agents: { [teo]: { default: "Nube Limitada/m1" } } });
    await t.db.query("UPDATE job SET status = 'succeeded' WHERE status IN ('queued', 'running')");
    const res = await seba.post(`/rooms/${web}/messages`, { text: "Teo, ¿estás?" }, { "idempotency-key": `llm-${++keySeq}` });
    expect(res.statusCode).toBe(201);
    await triggerOf(rt).pollOnce();
    await rt.queue.drain();
    const [job] = await t.db.query<{ status: string; attempts: number; run_at: Date; error: any }>(
      "SELECT status, attempts, run_at, error FROM job WHERE kind = 'agent.reply' ORDER BY created_at DESC LIMIT 1"
    );
    expect(job).toMatchObject({ status: "queued", attempts: 1 });
    expect(new Date(job!.run_at).getTime()).toBeGreaterThan(Date.now() + 500);
    await t.db.query("UPDATE job SET status = 'cancelled' WHERE kind = 'agent.reply' AND status = 'queued'");
  });

  it("residencia de datos: una sala sólo local no usa la nube", async () => {
    await routing({ agents: { [teo]: { default: "Nube Mock/nube-1" } }, fallbacks: ["Local Mock/llama3.2"], rooms: { [web]: { localOnly: true } } });
    cloud.requests.length = 0;
    await say("Teo, resumí lo charlado");
    expect((await lastJob()).result).toMatchObject({ locality: "local", fallbackFrom: "Nube Mock/nube-1" });
    expect(chatRequests(cloud)).toHaveLength(0);
  });
});

describe("presupuestos y uso", () => {
  let budgetId: string;

  it("CRUD de presupuestos (sólo administración)", async () => {
    expect((await julia.post("/model-budgets", { scope: "org", period: "month", hardLimitUsd: 1 })).statusCode).toBe(403);
    expect((await seba.post("/model-budgets", { scope: "room", period: "month" })).statusCode).toBe(400);
    const created = await seba.post("/model-budgets", { scope: "org", period: "month", softLimitUsd: 0.00001, hardLimitUsd: 0.0001, hardAction: "fallback_local" });
    expect(created.statusCode).toBe(201);
    budgetId = created.json().budget.id;
    expect((await seba.post("/model-budgets", { scope: "org", period: "month" })).statusCode).toBe(409);
    const listed = (await seba.get("/model-budgets")).json().budgets;
    expect(listed[0]).toMatchObject({ id: budgetId, scope: "org", hardLimitUsd: 0.0001, hardAction: "fallback_local" });
    expect(listed[0].spentUsd).toBeGreaterThan(0.0001);
  });

  it("tope duro: cae a un modelo local, avisa una sola vez por período", async () => {
    await routing({ agents: { [teo]: { default: "Nube Mock/nube-1" } }, fallbacks: ["Local Mock/llama3.2"] });
    cloud.requests.length = 0;
    await say("Teo, ¿y el presupuesto?");
    expect((await lastJob()).result).toMatchObject({ locality: "local", fallbackFrom: "Nube Mock/nube-1" });
    expect(chatRequests(cloud)).toHaveLength(0);
    await say("Teo, ¿seguimos?");
    const events = await t.db.query<{ payload: any }>("SELECT payload FROM event_outbox WHERE type = 'llm.budget_exceeded'");
    expect(events).toHaveLength(1);
    expect(events[0]!.payload.budget).toMatchObject({ id: budgetId, hardAction: "fallback_local" });
  });

  it("tope duro con bloqueo: el Director avisa sin iniciar el trabajo ni invocar al modelo", async () => {
    expect((await seba.put(`/model-budgets/${budgetId}`, { hardAction: "block" })).statusCode).toBe(200);
    await routing({ agents: { [teo]: { default: "Nube Mock/nube-1" } } });
    const jobs = () => t.db.query("SELECT id FROM job WHERE kind='agent.reply' ORDER BY id");
    const before = await jobs();
    const count = chatRequests(cloud).length;
    await say("Teo, ¿podés responder?");
    expect(await jobs()).toEqual(before);
    expect(chatRequests(cloud)).toHaveLength(count);
    const [last] = await t.db.query("SELECT direction FROM message WHERE room_id=$1 ORDER BY seq DESC LIMIT 1", [web]);
    expect(last).toMatchObject({direction:{role:"director",phase:"budget"}});
    expect((await seba.delete(`/model-budgets/${budgetId}`)).statusCode).toBe(204);
    await routing({});
  });

  it("uso agrupado por proveedor, agente y sala", async () => {
    expect((await julia.get("/usage")).statusCode).toBe(403);
    const byProvider = (await seba.get("/usage?groupBy=provider")).json();
    const nube = byProvider.groups.find((g: { label: string }) => g.label === "Nube Mock");
    expect(nube.calls).toBeGreaterThan(2);
    expect(nube.costUsd).toBeGreaterThan(0);
    expect(byProvider.groups.find((g: { label: string }) => g.label === "Nube Limitada")).toMatchObject({ errors: expect.any(Number) });
    expect(byProvider.totals.calls).toBeGreaterThan(nube.calls);
    const byAgent = (await seba.get("/usage?groupBy=agent")).json();
    expect(byAgent.groups.some((g: { key: string }) => g.key === teo)).toBe(true);
    const byRoom = (await seba.get(`/usage?groupBy=room&from=2020-01-01&to=2100-01-01`)).json();
    expect(byRoom.groups.some((g: { key: string }) => g.key === web)).toBe(true);
  });

  it("borrar un proveedor borra también su credencial automática", async () => {
    const list = (await seba.get("/model-providers")).json().providers;
    const limitedProvider = list.find((p: { name: string }) => p.name === "Nube Limitada");
    expect((await julia.delete(`/model-providers/${limitedProvider.id}`)).statusCode).toBe(403);
    expect((await seba.delete(`/model-providers/${limitedProvider.id}`)).statusCode).toBe(204);
    const secrets = (await seba.get("/secrets")).json().secrets.map((s: { name: string }) => s.name);
    expect(secrets).not.toContain("llm-nube-limitada");
    expect(secrets).toContain("llm-nube-mock");
  });
  it("elige según la especialidad sin configurar al agente y usa otra conexión cuando falla la primera", async () => {
    let limitedNow = false;
    const coding = await mockServer((req, res) => {
      if (req.path === "/v1/models") return json(res, 200, { data: [{ id: "especialista-coder" }] });
      if (limitedNow) return json(res, 429, { error: { message: "Rate limit" } });
      return answer(req, res, "Respuesta del modelo técnico.");
    });
    try {
      const created = await seba.post("/model-providers", { kind: "openai_compatible", name: "Modelo técnico", baseUrl: `${coding.url}/v1` });
      expect(created.statusCode).toBe(201);
      const id = created.json().provider.id;
      try {
        expect((await seba.put(`/rooms/${web}/agents/${teo}/config`, { model: null })).statusCode).toBe(200);
        await routing({ defaultModel: "auto" });
        await say("Teo, ¿cómo organizarías el código?");
        expect((await lastJob()).result).toMatchObject({ model: "especialista-coder", fallbackFrom: null });

        const summary = await complete(rt, {
          orgId: t.seed.orgId, taskType: "summarization", refs: ["auto"],
          request: { messages: [{ role: "user", content: "Resumí esta nota." }] }
        });
        expect(summary.model).not.toBe("especialista-coder");

        limitedNow = true;
        await say("Teo, ¿cómo organizarías las pruebas?");
        expect(await lastJob()).toMatchObject({
          status: "succeeded",
          result: { fallbackFrom: `${id}/especialista-coder` }
        });
        expect(coding.requests.filter(req => req.path === "/v1/models")).toHaveLength(1);
        expect(chatRequests(coding)).toHaveLength(2);
      } finally {
        await seba.delete(`/model-providers/${id}`);
        await routing({ defaultModel: "rules" });
      }
    } finally {
      await coding.close();
    }
  });


});
