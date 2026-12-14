import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { adapterFor, streamChat } from "../src/modules/llm/adapters/index.ts";
import { encodeEventStream, signV4 } from "../src/modules/llm/adapters/aws.ts";
import { BUILTIN_MODELS, costUsd } from "../src/modules/llm/catalog.ts";
import { LlmError } from "../src/modules/llm/errors.ts";
import { probe } from "../src/modules/llm/discovery.ts";
import type { ChatRequest, Connection, StreamEvent } from "../src/modules/llm/types.ts";
import { completion, conn, defaultBaseUrl, getKind, json, mockServer, sse, type MockServer } from "./llm-mock.ts";

let server: MockServer;
beforeAll(async () => {
  server = await mockServer();
});
afterAll(() => server.close());

const TOOLS: ChatRequest["tools"] = [{
  name: "artifact.read", description: "Lee la pieza", parameters: { type: "object", properties: { id: { type: "string" } }, required: ["id"] }
}];

async function collect(connection: Connection, request: ChatRequest) {
  const events: StreamEvent[] = [];
  for await (const event of streamChat(connection, request)) events.push(event);
  const done = events.at(-1) as Extract<StreamEvent, { type: "done" }>;
  return { events, text: events.filter((e) => e.type === "text").map((e) => (e as { delta: string }).delta).join(""), response: done.response };
}

async function failure(promise: Promise<unknown>): Promise<LlmError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(LlmError);
    return error as LlmError;
  }
  throw new Error("se esperaba un error");
}

/** Prueba común para los OpenAI-compatibles: chat, tool call (ida y vuelta) y streaming. */
function openAiCompatibleSuite(kind: string, model: string) {
  describe(`${kind} (OpenAI-compatible)`, () => {
    it("chat simple con bearer y el modelo pedido", async () => {
      server.handle((req, res) => json(res, 200, completion({ content: "Hola desde " + kind })));
      server.requests.length = 0;
      const reply = await adapterFor("openai").chat(conn(kind, `${server.url}/v1`), { model, system: "Sos breve.", messages: [{ role: "user", content: "hola" }] });
      expect(reply).toMatchObject({ text: `Hola desde ${kind}`, finishReason: "stop", usage: { inputTokens: 12, outputTokens: 5 } });
      const sent = server.requests[0]!;
      expect(sent.path).toBe("/v1/chat/completions");
      expect(sent.headers.authorization).toBe("Bearer sk-test-SECRETO-123");
      expect(sent.body).toMatchObject({ model, messages: [{ role: "system", content: "Sos breve." }, { role: "user", content: "hola" }] });
    });

    it("tool calling: nombres codificados, argumentos parseados y resultado devuelto", async () => {
      server.requests.length = 0;
      server.handle((req, res) => {
        const last = req.body.messages.at(-1);
        if (last.role === "tool") return json(res, 200, completion({ content: `Leí: ${last.content}` }));
        return json(res, 200, completion({ content: null, tool_calls: [{ id: "call_9", type: "function", function: { name: "artifact__read", arguments: "{\"id\":\"p1\"}" } }] }));
      });
      const c = conn(kind, `${server.url}/v1`);
      const first = await adapterFor("openai").chat(c, { model, messages: [{ role: "user", content: "leé la pieza" }], tools: TOOLS });
      expect(first.toolCalls).toEqual([{ id: "call_9", name: "artifact.read", args: { id: "p1" } }]);
      expect(first.finishReason).toBe("tool_calls");
      expect(server.requests[0]!.body.tools[0].function.name).toBe("artifact__read");
      const second = await adapterFor("openai").chat(c, {
        model, tools: TOOLS,
        messages: [
          { role: "user", content: "leé la pieza" },
          { role: "assistant", content: "", toolCalls: first.toolCalls },
          { role: "tool", toolCallId: "call_9", name: "artifact.read", content: "{\"titulo\":\"Forma\"}" }
        ]
      });
      expect(second.text).toBe("Leí: {\"titulo\":\"Forma\"}");
      const echoed = server.requests[1]!.body.messages;
      expect(echoed[1]).toMatchObject({ role: "assistant", content: null, tool_calls: [{ id: "call_9", function: { name: "artifact__read" } }] });
      expect(echoed[2]).toMatchObject({ role: "tool", tool_call_id: "call_9" });
    });

    it("streaming: texto incremental, tool call por partes y uso", async () => {
      server.handle((req, res) => sse(res, [
        { choices: [{ index: 0, delta: { role: "assistant", content: "Ho" } }] },
        { choices: [{ index: 0, delta: { content: "la" } }] },
        { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "artifact__read", arguments: "{\"id\":" } }] } }] },
        { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: "\"p1\"}" } }] }, finish_reason: "tool_calls" }] },
        { choices: [], usage: { prompt_tokens: 7, completion_tokens: 3 } }
      ]));
      server.requests.length = 0;
      const { events, text, response } = await collect(conn(kind, `${server.url}/v1`), { model, messages: [{ role: "user", content: "hola" }], tools: TOOLS });
      expect(text).toBe("Hola");
      expect(events.filter((e) => e.type === "text")).toHaveLength(2);
      expect(response).toMatchObject({ text: "Hola", toolCalls: [{ id: "c1", name: "artifact.read", args: { id: "p1" } }], usage: { inputTokens: 7, outputTokens: 3 } });
      expect(server.requests[0]!.body).toMatchObject({ stream: true });
    });
  });
}

describe("errores normalizados", () => {
  it("429 → rate_limit con retry-after; 401 → auth; contexto excedido; 5xx → unavailable; la clave nunca aparece", async () => {
    const c = conn("openai", `${server.url}/v1`);
    const request: ChatRequest = { model: "gpt-6-luna", messages: [{ role: "user", content: "x" }] };
    server.handle((req, res) => json(res, 429, { error: { message: "Rate limit reached" } }, { "retry-after": "7" }));
    const limited = await failure(adapterFor("openai").chat(c, request));
    expect(limited).toMatchObject({ kind: "rate_limit", retryable: true, statusCode: 503, code: "llm_rate_limit" });
    expect(limited.retryAfterMs).toBe(7000);

    server.handle((req, res) => json(res, 401, { error: { message: "Incorrect API key provided: sk-test-SECRETO-123" } }));
    const auth = await failure(adapterFor("openai").chat(c, request));
    expect(auth).toMatchObject({ kind: "auth", retryable: false, statusCode: 422 });
    expect(JSON.stringify({ m: auth.message, d: auth.details })).not.toContain("sk-test-SECRETO-123");

    server.handle((req, res) => json(res, 400, { error: { message: "This model's maximum context length is 8192 tokens", code: "context_length_exceeded" } }));
    expect((await failure(adapterFor("openai").chat(c, request))).kind).toBe("context_length");

    server.handle((req, res) => json(res, 503, { error: { message: "overloaded" } }));
    expect((await failure(adapterFor("openai").chat(c, request))).kind).toBe("unavailable");

    server.handle((req, res) => json(res, 400, { error: { message: "Content blocked by safety system (content_filter)" } }));
    expect((await failure(adapterFor("openai").chat(c, request))).kind).toBe("content_filter");
  });

  it("conexión rechazada → unavailable; demora → timeout", async () => {
    const closed = conn("openai", "http://127.0.0.1:1/v1");
    expect((await failure(adapterFor("openai").chat(closed, { model: "m", messages: [{ role: "user", content: "x" }] }))).kind).toBe("unavailable");
    server.handle(async (req, res) => {
      await new Promise((resolve) => setTimeout(resolve, 400));
      json(res, 200, completion({ content: "tarde" }));
    });
    const slow = conn("openai", `${server.url}/v1`, { timeoutMs: 100 });
    expect((await failure(adapterFor("openai").chat(slow, { model: "m", messages: [{ role: "user", content: "x" }], timeoutMs: 100 }))).kind).toBe("timeout");
  });
});

openAiCompatibleSuite("openai", "gpt-6.2-sol");

describe("OpenAI Responses (Codex y GPT-6 Luna)", () => {
  it("gpt-5.3-codex y gpt-6-luna salen por /v1/responses; un compatible no", async () => {
    server.requests.length = 0;
    server.handle((req, res) => json(res, 200, {
      id: "resp_1", model: req.body.model, status: "completed",
      output: [
        { type: "reasoning", summary: [{ type: "summary_text", text: "breve" }] },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "Listo" }] },
        { type: "function_call", call_id: "call_1", name: "artifact__read", arguments: "{\"id\":\"p1\"}" }
      ],
      usage: { input_tokens: 3, output_tokens: 2, output_tokens_details: { reasoning_tokens: 1 } }
    }));
    const reply = await adapterFor("openai").chat(conn("openai", `${server.url}/v1`), {
      model: "gpt-5.3-codex", system: "Sos breve.", messages: [{ role: "user", content: "hola" }],
      tools: TOOLS, temperature: 0.2, reasoningEffort: "low"
    });
    expect(server.requests[0]!.path).toBe("/v1/responses");
    expect(server.requests[0]!.body).toMatchObject({
      model: "gpt-5.3-codex", instructions: "Sos breve.", store: false,
      input: [{ role: "user", content: "hola" }],
      tools: [{ type: "function", name: "artifact__read" }],
      reasoning: { effort: "low" }
    });
    expect(server.requests[0]!.body).not.toHaveProperty("temperature");
    expect(server.requests[0]!.body).not.toHaveProperty("messages");
    expect(reply).toMatchObject({
      text: "Listo", reasoning: "breve", finishReason: "tool_calls",
      toolCalls: [{ id: "call_1", name: "artifact.read", args: { id: "p1" } }],
      usage: { inputTokens: 3, outputTokens: 2, reasoningTokens: 1 }
    });

    server.requests.length = 0;
    await adapterFor("openai").chat(conn("openai", `${server.url}/v1`), {
      model: "gpt-6-luna", tools: TOOLS,
      messages: [
        { role: "user", content: "leé" },
        { role: "assistant", content: "", toolCalls: [{ id: "call_1", name: "artifact.read", args: { id: "p1" } }] },
        { role: "tool", toolCallId: "call_1", name: "artifact.read", content: "{\"ok\":true}" }
      ]
    });
    expect(server.requests[0]!.path).toBe("/v1/responses");
    expect(server.requests[0]!.body.input[1]).toMatchObject({ type: "function_call", call_id: "call_1", name: "artifact__read" });
    expect(server.requests[0]!.body.input[2]).toMatchObject({ type: "function_call_output", call_id: "call_1", output: "{\"ok\":true}" });

    server.requests.length = 0;
    server.handle((req, res) => json(res, 200, completion({ content: "GLM" })));
    await adapterFor("openai").chat(conn("zai", `${server.url}/v1`), { model: "gpt-5.3-codex", messages: [{ role: "user", content: "hola" }] });
    expect(server.requests[0]!.path).toBe("/v1/chat/completions");
  });

  it("si chat/completions pide /v1/responses, reintenta por ese endpoint", async () => {
    server.requests.length = 0;
    server.handle((req, res) => {
      if (req.path.endsWith("/chat/completions")) {
        return json(res, 400, { error: { message: "This model is not supported in the v1/chat/completions endpoint. Use the v1/responses endpoint instead." } });
      }
      return json(res, 200, { status: "completed", model: "gpt-6.2-sol", output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }], usage: { input_tokens: 1, output_tokens: 1 } });
    });
    const reply = await adapterFor("openai").chat(conn("openai", `${server.url}/v1`), { model: "gpt-6.2-sol", messages: [{ role: "user", content: "x" }] });
    expect(reply.text).toBe("ok");
    expect(server.requests.map((item) => item.path)).toEqual(["/v1/chat/completions", "/v1/responses"]);
  });

  it("streaming de responses: deltas de texto y tool call", async () => {
    server.handle((req, res) => sse(res, [
      ["response.output_text.delta", { type: "response.output_text.delta", delta: "Lis" }],
      ["response.output_text.delta", { type: "response.output_text.delta", delta: "to" }],
      ["response.completed", {
        type: "response.completed",
        response: {
          status: "completed", model: "gpt-6-luna",
          output: [
            { type: "message", content: [{ type: "output_text", text: "Listo" }] },
            { type: "function_call", call_id: "c1", name: "artifact__read", arguments: "{\"id\":\"p1\"}" }
          ],
          usage: { input_tokens: 4, output_tokens: 2 }
        }
      }]
    ]));
    server.requests.length = 0;
    const { text, response } = await collect(conn("openai", `${server.url}/v1`), { model: "gpt-6-luna", messages: [{ role: "user", content: "hola" }], tools: TOOLS });
    expect(server.requests[0]!.path).toBe("/v1/responses");
    expect(server.requests[0]!.body.stream).toBe(true);
    expect(text).toBe("Listo");
    expect(response).toMatchObject({ text: "Listo", toolCalls: [{ id: "c1", name: "artifact.read", args: { id: "p1" } }], usage: { inputTokens: 4, outputTokens: 2 } });
  });
});
describe("SubQ Savant (Responses)", () => {
  const request: ChatRequest = { model: "subq-savant-1.4", messages: [{ role: "user", content: "Revisá las tareas" }], tools: TOOLS };

  it("mapea el texto visible y deja el razonamiento aparte", async () => {
    server.requests.length = 0;
    server.handle((req, res) => json(res, 200, {
      id: "resp_s1", model: "subq-savant-1.4", status: "completed",
      output: [
        { type: "reasoning", summary: [{ type: "summary_text", text: "Pensé el plan de lectura." }] },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "Leí el mapa y falta implementar el botón Work." }] }
      ],
      usage: { input_tokens: 40, output_tokens: 103, output_tokens_details: { reasoning_tokens: 62 } }
    }));
    const reply = await adapterFor("openai").chat(conn("subq", `${server.url}/v1`), request);
    expect(server.requests[0]!.path).toBe("/v1/responses");
    expect(reply.text).toBe("Leí el mapa y falta implementar el botón Work.");
    expect(reply.reasoning).toBe("Pensé el plan de lectura.");
    expect(reply.text).not.toContain("Pensé");
    expect(reply.finishReason).toBe("stop");
    expect(reply.usage).toMatchObject({ inputTokens: 40, outputTokens: 103, reasoningTokens: 62 });
  });

  it("un turno con tool calls y sin texto devuelve las herramientas y el texto vacío", async () => {
    server.handle((req, res) => json(res, 200, {
      id: "resp_s2", model: "subq-savant-1.4", status: "completed",
      output: [
        { type: "reasoning", summary: [{ type: "summary_text", text: "Busco las tareas." }] },
        { type: "function_call", call_id: "call_w", name: "desk__find_tasks", arguments: "{\"query\":\"Work\"}" }
      ],
      usage: { input_tokens: 30, output_tokens: 70, output_tokens_details: { reasoning_tokens: 60 } }
    }));
    const reply = await adapterFor("openai").chat(conn("subq", `${server.url}/v1`), request);
    expect(reply.text).toBe("");
    expect(reply.toolCalls).toEqual([{ id: "call_w", name: "desk.find_tasks", args: { query: "Work" } }]);
    expect(reply.finishReason).toBe("tool_calls");
    expect(reply.reasoning).toBe("Busco las tareas.");
  });

  it("lee el texto de un mensaje posterior al razonamiento, aunque venga como string", async () => {
    server.handle((req, res) => json(res, 200, {
      status: "completed", model: "subq-savant-1.4",
      output: [
        { type: "reasoning", content: [{ type: "reasoning_text", text: "Razonamiento largo." }] },
        { type: "message", role: "assistant", content: "Texto visible completo, sin recortes." }
      ],
      usage: { input_tokens: 10, output_tokens: 1445, output_tokens_details: { reasoning_tokens: 1367 } }
    }));
    const reply = await adapterFor("openai").chat(conn("subq", `${server.url}/v1`), request);
    expect(reply.text).toBe("Texto visible completo, sin recortes.");
    expect(reply.reasoning).toBe("Razonamiento largo.");
    expect(reply.text).not.toContain("Razonamiento");
  });
});

openAiCompatibleSuite("zai", "glm-4.6");
openAiCompatibleSuite("moonshot", "kimi-k3");
openAiCompatibleSuite("deepseek", "deepseek-flash");
openAiCompatibleSuite("inception", "mercury-3");
openAiCompatibleSuite("ollama", "llama3.2");

describe("proveedores de primera clase (registro)", () => {
  it("Z.ai, Kimi, DeepSeek e Inception tienen tipo, URL por defecto, regiones y modelos propios", () => {
    const zai = getKind("zai")!;
    expect(defaultBaseUrl(zai, {}, "openai")).toBe("https://api.z.ai/api/paas/v4");
    expect(defaultBaseUrl(zai, { region: "china" }, "openai")).toBe("https://open.bigmodel.cn/api/paas/v4");
    expect(defaultBaseUrl(zai, {}, "anthropic")).toBe("https://api.z.ai/api/anthropic");
    const kimi = getKind("moonshot")!;
    expect(kimi.displayName).toBe("Kimi");
    expect(defaultBaseUrl(kimi, {}, "openai")).toBe("https://api.moonshot.ai/v1");
    expect(defaultBaseUrl(kimi, { region: "china" }, "openai")).toBe("https://api.moonshot.cn/v1");
    expect(defaultBaseUrl(getKind("deepseek")!, {}, "openai")).toBe("https://api.deepseek.com");
    expect(defaultBaseUrl(getKind("inception")!, {}, "openai")).toBe("https://api.inceptionlabs.ai/v1");
    for (const kind of ["zai", "moonshot", "deepseek", "inception"]) {
      expect(getKind(kind)!.requiresKey).toBe(true);
      expect(BUILTIN_MODELS.filter((m) => m.kind === kind && !m.deprecated).length).toBeGreaterThan(0);
    }
    const flash = BUILTIN_MODELS.find((m) => m.kind === "deepseek" && m.id === "deepseek-flash")!;
    expect(costUsd(flash, { inputTokens: 1_000_000, outputTokens: 1_000_000 })).toBeCloseTo(flash.pricing.input! + flash.pricing.output!, 6);
  });

  it("DeepSeek: reasoning_content queda fuera del texto y se reenvía en el turno siguiente con tools", async () => {
    const c = conn("deepseek", server.url);
    server.requests.length = 0;
    server.handle((req, res) => {
      if (req.body.messages.at(-1).role === "tool") return json(res, 200, completion({ content: "Listo.", reasoning_content: "Ya tengo el dato." }));
      return json(res, 200, completion({
        content: "", reasoning_content: "Necesito leer la pieza primero.",
        tool_calls: [{ id: "t1", type: "function", function: { name: "artifact__read", arguments: "{\"id\":\"p1\"}" } }]
      }));
    });
    const first = await adapterFor("openai").chat(c, { model: "deepseek-flash", messages: [{ role: "user", content: "¿qué dice?" }], tools: TOOLS });
    expect(first.text).toBe("");
    expect(first.reasoning).toBe("Necesito leer la pieza primero.");
    expect(server.requests[0]!.path).toBe("/chat/completions");
    const second = await adapterFor("openai").chat(c, {
      model: "deepseek-flash", tools: TOOLS,
      messages: [
        { role: "user", content: "¿qué dice?" },
        { role: "assistant", content: "", toolCalls: first.toolCalls, reasoning: first.reasoning! },
        { role: "tool", toolCallId: "t1", name: "artifact.read", content: "{}" }
      ]
    });
    expect(second).toMatchObject({ text: "Listo.", reasoning: "Ya tengo el dato." });
    expect(server.requests[1]!.body.messages[1]).toMatchObject({ role: "assistant", reasoning_content: "Necesito leer la pieza primero." });
  });

  it("DeepSeek en streaming: los deltas de razonamiento no se mezclan con el texto", async () => {
    server.handle((req, res) => sse(res, [
      { choices: [{ index: 0, delta: { reasoning_content: "Pienso" } }] },
      { choices: [{ index: 0, delta: { reasoning_content: " un poco." } }] },
      { choices: [{ index: 0, delta: { content: "Respuesta" } }] },
      { choices: [{ index: 0, delta: { content: " final" }, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 9, completion_tokens_details: { reasoning_tokens: 4 } } }
    ]));
    const { events, text, response } = await collect(conn("deepseek", server.url), { model: "deepseek-flash", messages: [{ role: "user", content: "hola" }] });
    expect(text).toBe("Respuesta final");
    expect(events.filter((e) => e.type === "reasoning").map((e) => (e as { delta: string }).delta).join("")).toBe("Pienso un poco.");
    expect(response).toMatchObject({ text: "Respuesta final", reasoning: "Pienso un poco.", usage: { outputTokens: 9, reasoningTokens: 4 } });
  });

  it("Inception: temperature ajustada a [0.5, 1], max_completion_tokens y sin parámetros no soportados", async () => {
    server.requests.length = 0;
    server.handle((req, res) => json(res, 200, completion({ content: "ok" })));
    await adapterFor("openai").chat(conn("inception", `${server.url}/v1`), {
      model: "mercury-3", messages: [{ role: "user", content: "x" }], temperature: 0.1, maxTokens: 300,
      extra: { top_p: 0.9, seed: 4, presence_penalty: 1, frequency_penalty: 1 }
    });
    const body = server.requests[0]!.body;
    expect(body).toMatchObject({ temperature: 0.5, max_completion_tokens: 300 });
    for (const param of ["top_p", "seed", "presence_penalty", "frequency_penalty", "max_tokens"]) expect(body).not.toHaveProperty(param);
  });

  it("Kimi: /models trae ventana de contexto y capacidades", async () => {
    server.handle((req, res) => json(res, 200, { data: [{ id: "kimi-k3", context_length: 1_048_576, supports_image_in: true, supports_reasoning: true }] }));
    const models = await adapterFor("openai").listModels!(conn("moonshot", `${server.url}/v1`));
    expect(models).toEqual([{ id: "kimi-k3", contextWindow: 1_048_576, capabilities: { vision: true, reasoning: true } }]);
  });

  it("Z.ai por el endpoint Anthropic-compatible", async () => {
    server.requests.length = 0;
    server.handle((req, res) => json(res, 200, { id: "m1", type: "message", role: "assistant", model: "glm-4.6", content: [{ type: "text", text: "Hola GLM" }], stop_reason: "end_turn", usage: { input_tokens: 4, output_tokens: 2 } }));
    const c = conn("zai", `${server.url}/api/anthropic`, { protocol: "anthropic" });
    const reply = await adapterFor("anthropic").chat(c, { model: "glm-4.6", messages: [{ role: "user", content: "hola" }] });
    expect(reply.text).toBe("Hola GLM");
    expect(server.requests[0]!.path).toBe("/api/anthropic/v1/messages");
  });
});

describe("Anthropic (nativo)", () => {
  const c = () => conn("anthropic", server.url);

  it("chat con tool_use, thinking y salida estructurada por tool forzada", async () => {
    server.requests.length = 0;
    server.handle((req, res) => json(res, 200, {
      id: "m1", type: "message", role: "assistant", model: "claude-sonnet-5-5",
      content: [
        { type: "thinking", thinking: "Hay que leer.", signature: "sig-1" },
        { type: "text", text: "Voy a leerla." },
        { type: "tool_use", id: "tu_1", name: "artifact__read", input: { id: "p1" } }
      ],
      stop_reason: "tool_use", usage: { input_tokens: 20, output_tokens: 8 }
    }));
    const reply = await adapterFor("anthropic").chat(c(), { model: "claude-sonnet-5-5", system: "Sos Clara.", messages: [{ role: "user", content: "leé" }], tools: TOOLS, maxTokens: 500 });
    expect(reply).toMatchObject({ text: "Voy a leerla.", reasoning: "Hay que leer.", finishReason: "tool_calls", usage: { inputTokens: 20, outputTokens: 8 } });
    expect(reply.toolCalls[0]).toMatchObject({ id: "tu_1", name: "artifact.read", args: { id: "p1" } });
    const sent = server.requests[0]!;
    expect(sent.path).toBe("/v1/messages");
    expect(sent.headers["x-api-key"]).toBe("sk-test-SECRETO-123");
    expect(sent.headers["anthropic-version"]).toBeTruthy();
    expect(sent.body).toMatchObject({ model: "claude-sonnet-5-5", system: "Sos Clara.", max_tokens: 500, tools: [{ name: "artifact__read" }] });

    server.handle((req, res) => {
      const result = req.body.messages.at(-1).content[0];
      expect(result).toMatchObject({ type: "tool_result", tool_use_id: "tu_1" });
      json(res, 200, { content: [{ type: "text", text: "Dice Forma." }], stop_reason: "end_turn", usage: { input_tokens: 30, output_tokens: 3 } });
    });
    const second = await adapterFor("anthropic").chat(c(), {
      model: "claude-sonnet-5-5", tools: TOOLS,
      messages: [
        { role: "user", content: "leé" },
        { role: "assistant", content: "Voy a leerla.", toolCalls: reply.toolCalls, reasoning: reply.reasoning! },
        { role: "tool", toolCallId: "tu_1", name: "artifact.read", content: "{\"titulo\":\"Forma\"}" }
      ]
    });
    expect(second.text).toBe("Dice Forma.");
    const assistant = server.requests[1]!.body.messages[1];
    expect(assistant.content.map((b: { type: string }) => b.type)).toEqual(["thinking", "text", "tool_use"]);

    server.handle((req, res) => json(res, 200, { content: [{ type: "tool_use", id: "x", name: "responder_json", input: { ok: true } }], stop_reason: "tool_use", usage: { input_tokens: 1, output_tokens: 1 } }));
    const structured = await adapterFor("anthropic").chat(c(), {
      model: "claude-haiku-5-5", messages: [{ role: "user", content: "json" }],
      responseFormat: { type: "json_schema", name: "r", schema: { type: "object", properties: { ok: { type: "boolean" } } } }
    });
    expect(JSON.parse(structured.text)).toEqual({ ok: true });
    expect(structured.toolCalls).toEqual([]);
  });

  it("streaming SSE con texto y tool_use por partes", async () => {
    server.handle((req, res) => sse(res, [
      ["message_start", { type: "message_start", message: { model: "claude-sonnet-5-5", usage: { input_tokens: 11, output_tokens: 0 } } }],
      ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
      ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hola " } }],
      ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Seba" } }],
      ["content_block_stop", { type: "content_block_stop", index: 0 }],
      ["content_block_start", { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "tu_2", name: "artifact__read", input: {} } }],
      ["content_block_delta", { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "{\"id\":" } }],
      ["content_block_delta", { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "\"p2\"}" } }],
      ["content_block_stop", { type: "content_block_stop", index: 1 }],
      ["message_delta", { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 6 } }],
      ["message_stop", { type: "message_stop" }]
    ], false));
    const { text, response } = await collect(c(), { model: "claude-sonnet-5-5", messages: [{ role: "user", content: "hola" }], tools: TOOLS });
    expect(text).toBe("Hola Seba");
    expect(response).toMatchObject({ text: "Hola Seba", toolCalls: [{ id: "tu_2", name: "artifact.read", args: { id: "p2" } }], usage: { inputTokens: 11, outputTokens: 6 } });
  });

  it("overloaded (529) → unavailable", async () => {
    server.handle((req, res) => json(res, 529, { type: "error", error: { type: "overloaded_error", message: "Overloaded" } }));
    expect((await failure(adapterFor("anthropic").chat(c(), { model: "m", messages: [{ role: "user", content: "x" }] }))).kind).toBe("unavailable");
  });
});

describe("Gemini (nativo)", () => {
  const c = () => conn("gemini", server.url);

  it("chat con functionCall, thoughtSignature y clave en x-goog-api-key", async () => {
    server.requests.length = 0;
    server.handle((req, res) => json(res, 200, {
      candidates: [{ content: { role: "model", parts: [{ text: "Pensando...", thought: true }, { functionCall: { name: "artifact__read", args: { id: "p1" } }, thoughtSignature: "ts-1" }] }, finishReason: "STOP" }],
      usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 4 }
    }));
    const reply = await adapterFor("gemini").chat(c(), { model: "gemini-4-hydrogen", system: "Sos Inés.", messages: [{ role: "user", content: "leé" }], tools: TOOLS });
    expect(reply).toMatchObject({ text: "", reasoning: "Pensando...", finishReason: "tool_calls", usage: { inputTokens: 9, outputTokens: 4 } });
    expect(reply.toolCalls[0]).toMatchObject({ name: "artifact.read", args: { id: "p1" }, meta: { thoughtSignature: "ts-1" } });
    const sent = server.requests[0]!;
    expect(sent.path).toBe("/v1beta/models/gemini-4-hydrogen:generateContent");
    expect(sent.headers["x-goog-api-key"]).toBe("sk-test-SECRETO-123");
    expect(sent.body.systemInstruction.parts[0].text).toBe("Sos Inés.");
    expect(sent.body.tools[0].functionDeclarations[0].name).toBe("artifact__read");

    server.handle((req, res) => json(res, 200, { candidates: [{ content: { parts: [{ text: "Listo" }] }, finishReason: "STOP" }] }));
    await adapterFor("gemini").chat(c(), {
      model: "gemini-4-hydrogen", tools: TOOLS,
      messages: [
        { role: "user", content: "leé" },
        { role: "assistant", content: "", toolCalls: reply.toolCalls },
        { role: "tool", toolCallId: reply.toolCalls[0]!.id, name: "artifact.read", content: "{\"ok\":true}" }
      ]
    });
    const contents = server.requests[1]!.body.contents;
    expect(contents[1].parts[0]).toMatchObject({ functionCall: { name: "artifact__read" }, thoughtSignature: "ts-1" });
    expect(contents[2].parts[0].functionResponse).toMatchObject({ name: "artifact__read" });
  });

  it("streaming por SSE (alt=sse)", async () => {
    server.requests.length = 0;
    server.handle((req, res) => sse(res, [
      { candidates: [{ content: { parts: [{ text: "Hola" }] } }] },
      { candidates: [{ content: { parts: [{ text: " Inés" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 2 } }
    ], false));
    const { text, response } = await collect(c(), { model: "gemini-4-neon", messages: [{ role: "user", content: "hola" }] });
    expect(text).toBe("Hola Inés");
    expect(response.usage).toMatchObject({ inputTokens: 2, outputTokens: 2 });
    expect(server.requests[0]!.path).toBe("/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse");
  });

  it("bloqueo de seguridad → content_filter; 429 con RetryInfo → rate_limit", async () => {
    server.handle((req, res) => json(res, 200, { promptFeedback: { blockReason: "SAFETY" } }));
    expect((await failure(adapterFor("gemini").chat(c(), { model: "m", messages: [{ role: "user", content: "x" }] }))).kind).toBe("content_filter");
    server.handle((req, res) => json(res, 429, { error: { code: 429, message: "Quota", details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "12s" }] } }));
    const limited = await failure(adapterFor("gemini").chat(c(), { model: "m", messages: [{ role: "user", content: "x" }] }));
    expect(limited).toMatchObject({ kind: "rate_limit" });
    expect(limited.retryAfterMs).toBe(12_000);
    server.handle((req, res) => json(res, 429, { error: { message: "You exceeded your current quota, please check your plan and billing details. For more information on this error, head to: https://aistudio.google.com/docs/rate-limits." } }));
    const spent = await failure(adapterFor("gemini").chat(c(), { model: "m", messages: [{ role: "user", content: "x" }] }));
    expect(spent).toMatchObject({ kind: "provider_quota", retryable: false, statusCode: 422 });
  });
});

describe("Bedrock (Converse + SigV4)", () => {
  it("firma SigV4 igual al vector oficial get-vanilla", () => {
    const headers = signV4({
      method: "GET", url: "https://example.amazonaws.com/", region: "us-east-1", service: "service",
      credentials: { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY" },
      date: new Date("2015-08-30T12:36:00Z")
    });
    expect(headers["x-amz-date"]).toBe("20150830T123600Z");
    expect(headers.authorization).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, " +
      "Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31"
    );
  });

  it("Converse con toolUse: firma, path con el modelId codificado y respuesta normalizada", async () => {
    server.requests.length = 0;
    server.handle((req, res) => json(res, 200, {
      output: { message: { role: "assistant", content: [{ text: "Leo." }, { toolUse: { toolUseId: "tu1", name: "artifact__read", input: { id: "p1" } } }] } },
      stopReason: "tool_use", usage: { inputTokens: 15, outputTokens: 6 }
    }));
    const c = conn("bedrock", server.url, { apiKey: JSON.stringify({ accessKeyId: "AKIAEXAMPLE123456789", secretAccessKey: "secreto", sessionToken: "tok" }), options: { region: "eu-west-1" } });
    const reply = await adapterFor("bedrock").chat(c, { model: "amazon.nova-pro-v1:0", system: "Sos Teo.", messages: [{ role: "user", content: "leé" }], tools: TOOLS, temperature: 0.3 });
    expect(reply).toMatchObject({ text: "Leo.", finishReason: "tool_calls", usage: { inputTokens: 15, outputTokens: 6 } });
    expect(reply.toolCalls[0]).toMatchObject({ id: "tu1", name: "artifact.read", args: { id: "p1" } });
    const sent = server.requests[0]!;
    expect(sent.path).toBe("/model/amazon.nova-pro-v1%3A0/converse");
    expect(String(sent.headers.authorization)).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE123456789\/\d{8}\/eu-west-1\/bedrock\/aws4_request, SignedHeaders=accept;content-type;host;x-amz-date;x-amz-security-token, Signature=[0-9a-f]{64}$/);
    expect(sent.headers["x-amz-security-token"]).toBe("tok");
    expect(sent.body).toMatchObject({ system: [{ text: "Sos Teo." }], inferenceConfig: { temperature: 0.3 }, toolConfig: { tools: [{ toolSpec: { name: "artifact__read" } }] } });
  });

  it("ConverseStream decodifica el event-stream binario", async () => {
    server.handle((req, res) => {
      res.writeHead(200, { "content-type": "application/vnd.amazon.eventstream" });
      const frame = (type: string, payload: unknown) => res.write(encodeEventStream({ ":event-type": type, ":message-type": "event", ":content-type": "application/json" }, payload));
      frame("messageStart", { role: "assistant" });
      frame("contentBlockDelta", { contentBlockIndex: 0, delta: { text: "Hola " } });
      frame("contentBlockDelta", { contentBlockIndex: 0, delta: { text: "Teo" } });
      frame("contentBlockStop", { contentBlockIndex: 0 });
      frame("messageStop", { stopReason: "end_turn" });
      frame("metadata", { usage: { inputTokens: 3, outputTokens: 2 } });
      res.end();
    });
    const c = conn("bedrock", server.url, { apiKey: "bedrock-api-key-xyz" });
    const { text, response } = await collect(c, { model: "anthropic.claude-sonnet", messages: [{ role: "user", content: "hola" }] });
    expect(text).toBe("Hola Teo");
    expect(response.usage).toEqual({ inputTokens: 3, outputTokens: 2 });
    expect(server.requests.at(-1)!.headers.authorization).toBe("Bearer bedrock-api-key-xyz");
  });
});

describe("Cohere (nativo v2)", () => {
  it("chat con tool_calls y streaming", async () => {
    server.requests.length = 0;
    server.handle((req, res) => json(res, 200, {
      message: { role: "assistant", tool_plan: "Leo la pieza.", tool_calls: [{ id: "c1", type: "function", function: { name: "artifact__read", arguments: "{\"id\":\"p1\"}" } }] },
      finish_reason: "TOOL_CALL", usage: { tokens: { input_tokens: 8, output_tokens: 4 } }
    }));
    const c = conn("cohere", server.url);
    const reply = await adapterFor("cohere").chat(c, { model: "command-a-03-2025", messages: [{ role: "user", content: "leé" }], tools: TOOLS });
    expect(reply).toMatchObject({ reasoning: "Leo la pieza.", finishReason: "tool_calls", toolCalls: [{ id: "c1", name: "artifact.read", args: { id: "p1" } }], usage: { inputTokens: 8, outputTokens: 4 } });
    expect(server.requests[0]!.path).toBe("/v2/chat");

    server.handle((req, res) => sse(res, [
      { type: "message-start" },
      { type: "content-delta", index: 0, delta: { message: { content: { text: "Ho" } } } },
      { type: "content-delta", index: 0, delta: { message: { content: { text: "la" } } } },
      { type: "message-end", delta: { finish_reason: "COMPLETE", usage: { tokens: { input_tokens: 2, output_tokens: 1 } } } }
    ], false));
    const { text, response } = await collect(c, { model: "command-a-03-2025", messages: [{ role: "user", content: "hola" }] });
    expect(text).toBe("Hola");
    expect(response.usage).toEqual({ inputTokens: 2, outputTokens: 1 });
  });
});

describe("detección local", () => {
  it("Ollama por /api/tags y vLLM por owned_by", async () => {
    server.handle((req, res) => {
      if (req.path === "/api/tags") return json(res, 200, { models: [{ name: "llama3.2:3b", details: { parameter_size: "3B", quantization_level: "Q4_K_M" } }, { name: "nomic-embed-text:latest" }] });
      return json(res, 404, {});
    });
    const ollama = await probe(server.url);
    expect(ollama).toMatchObject({ kind: "ollama", baseUrl: `${server.url}/v1`, locality: "local" });
    expect(ollama!.models.map((m) => m.id)).toEqual(["llama3.2:3b", "nomic-embed-text:latest"]);
    expect(ollama!.models[1]!.capabilities).toEqual({ embeddings: true });

    server.handle((req, res) => {
      if (req.path === "/v1/models") return json(res, 200, { object: "list", data: [{ id: "Qwen/Qwen3-8B", owned_by: "vllm", max_model_len: 32768 }] });
      return json(res, 404, {});
    });
    expect(await probe(server.url)).toMatchObject({ kind: "vllm", locality: "self_hosted", models: [{ id: "Qwen/Qwen3-8B", contextWindow: 32768 }] });

    server.handle((req, res) => json(res, 404, {}));
    expect(await probe(server.url)).toBeNull();
  });
});
