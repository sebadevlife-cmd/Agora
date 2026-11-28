import { LlmError } from "../errors.ts";
import { getKind, type OpenAiQuirks } from "../kinds.ts";
import { readSse, requestJson, requestStream, trimSlash } from "../http.ts";
import {
  decodeToolName, emptyUsage, encodeToolName, parseArgs,
  type Adapter, type ChatMessage, type ChatRequest, type ChatResponse, type Connection, type ContentPart, type DiscoveredModel,
  type FinishReason, type StreamEvent, type ToolCall, type Usage
} from "../types.ts";

const quirksOf = (conn: Connection): OpenAiQuirks => ({ ...(getKind(conn.kind)?.openai ?? {}), ...((conn.options.quirks as OpenAiQuirks) ?? {}) });

function url(conn: Connection, path: string, model?: string): string {
  const base = trimSlash(conn.baseUrl);
  const q = quirksOf(conn);
  if (q.azure) {
    const version = String(conn.options.apiVersion ?? "2024-10-21");
    if (version === "v1") return `${base}/openai/v1${path}`;
    const deployment = path === "/models" ? "" : `/deployments/${encodeURIComponent(model ?? "")}`;
    return `${base}/openai${deployment}${path}?api-version=${encodeURIComponent(version)}`;
  }
  return `${base}${path}`;
}

function headers(conn: Connection): Record<string, string> {
  const q = quirksOf(conn);
  const extra = (conn.options.headers as Record<string, string>) ?? {};
  if (!conn.apiKey) return { ...extra };
  return q.auth === "api-key" ? { "api-key": conn.apiKey, ...extra } : { authorization: `Bearer ${conn.apiKey}`, ...extra };
}

function part(item: ContentPart) {
  if (item.type === "text") return { type: "text", text: item.text };
  return { type: "image_url", image_url: { url: item.data ? `data:${item.mediaType};base64,${item.data}` : item.url } };
}

function messages(request: ChatRequest, q: OpenAiQuirks) {
  const out: unknown[] = [];
  let system = request.system ?? "";
  if (request.responseFormat?.type === "json_schema" && !q.jsonSchema) {
    system += `\n\nRespondé únicamente con JSON válido (json) que cumpla este esquema:\n${JSON.stringify(request.responseFormat.schema)}`;
  } else if (request.responseFormat?.type === "json" && !/json/i.test(system)) {
    system += "\n\nRespondé únicamente con un objeto JSON válido.";
  }
  if (system.trim()) out.push({ role: "system", content: system.trim() });
  for (const message of request.messages as ChatMessage[]) {
    if (message.role === "system") out.push({ role: "system", content: message.content });
    else if (message.role === "tool") out.push({ role: "tool", tool_call_id: message.toolCallId, content: message.content });
    else if (message.role === "assistant") {
      out.push({
        role: "assistant",
        content: message.content || (message.toolCalls?.length ? null : ""),
        ...(q.echoReasoning && message.reasoning ? { reasoning_content: message.reasoning } : {}),
        ...(message.toolCalls?.length
          ? { tool_calls: message.toolCalls.map((call) => ({ id: call.id, type: "function", function: { name: encodeToolName(call.name), arguments: JSON.stringify(call.args) } })) }
          : {})
      });
    } else {
      out.push({ role: "user", content: typeof message.content === "string" ? message.content : message.content.map(part) });
    }
  }
  return out;
}

export function buildBody(conn: Connection, request: ChatRequest, stream: boolean): Record<string, unknown> {
  const q = quirksOf(conn);
  const body: Record<string, unknown> = { model: request.model, messages: messages(request, q) };
  if (request.temperature !== undefined && !(q.noTemperature?.test(request.model))) {
    body.temperature = q.temperatureRange
      ? Math.min(q.temperatureRange[1], Math.max(q.temperatureRange[0], request.temperature))
      : request.temperature;
  }
  if (request.maxTokens) body[q.maxTokensField ?? "max_tokens"] = request.maxTokens;
  if (request.tools?.length) {
    body.tools = request.tools.map((tool) => ({ type: "function", function: { name: encodeToolName(tool.name), description: tool.description, parameters: tool.parameters } }));
    if (request.toolChoice) {
      body.tool_choice = typeof request.toolChoice === "string"
        ? request.toolChoice
        : { type: "function", function: { name: encodeToolName(request.toolChoice.name) } };
    }
  }
  if (request.responseFormat) {
    body.response_format = request.responseFormat.type === "json_schema" && q.jsonSchema
      ? { type: "json_schema", json_schema: { name: request.responseFormat.name, schema: request.responseFormat.schema, strict: request.responseFormat.strict ?? false } }
      : { type: "json_object" };
  }
  if (request.reasoningEffort) body.reasoning_effort = request.reasoningEffort;
  if (stream) {
    body.stream = true;
    if (q.streamUsage !== false) body.stream_options = { include_usage: true };
  }
  Object.assign(body, (conn.options.extraBody as Record<string, unknown>) ?? {}, request.extra ?? {});
  for (const param of q.stripParams ?? []) delete body[param];
  return body;
}

const finish = (reason: unknown, hasTools: boolean): FinishReason => {
  if (hasTools || reason === "tool_calls" || reason === "function_call") return "tool_calls";
  if (reason === "length") return "length";
  if (reason === "content_filter" || reason === "sensitive") return "content_filter";
  return reason === "stop" || reason === "eos" || reason == null ? "stop" : "other";
};

const usageOf = (raw: any): Usage => ({
  inputTokens: Number(raw?.prompt_tokens ?? raw?.input_tokens ?? 0),
  outputTokens: Number(raw?.completion_tokens ?? raw?.output_tokens ?? 0),
  ...(raw?.completion_tokens_details?.reasoning_tokens ?? raw?.reasoning_tokens
    ? { reasoningTokens: Number(raw?.completion_tokens_details?.reasoning_tokens ?? raw?.reasoning_tokens) }
    : {}),
  ...(raw?.prompt_tokens_details?.cached_tokens ?? raw?.prompt_cache_hit_tokens ?? raw?.cached_input_tokens
    ? { cachedInputTokens: Number(raw?.prompt_tokens_details?.cached_tokens ?? raw?.prompt_cache_hit_tokens ?? raw?.cached_input_tokens) }
    : {})
});

/** Algunos modelos locales devuelven el razonamiento dentro de <think>...</think>. */
function splitThink(text: string): { text: string; reasoning: string } {
  const match = /^\s*<think>([\s\S]*?)<\/think>\s*/.exec(text);
  return match ? { text: text.slice(match[0].length), reasoning: match[1]!.trim() } : { text, reasoning: "" };
}

export function parseChat(data: any, model: string): ChatResponse {
  const choice = data?.choices?.[0] ?? {};
  const message = choice.message ?? {};
  const toolCalls: ToolCall[] = (message.tool_calls ?? []).map((call: any, index: number) => ({
    id: String(call.id ?? `call_${index}`),
    name: decodeToolName(String(call.function?.name ?? "")),
    args: parseArgs(call.function?.arguments)
  }));
  const raw = typeof message.content === "string" ? message.content : Array.isArray(message.content)
    ? message.content.map((item: any) => item?.text ?? "").join("") : "";
  const think = splitThink(raw);
  const reasoning = String(message.reasoning_content ?? message.reasoning ?? "") || think.reasoning;
  return {
    text: think.text,
    toolCalls,
    ...(reasoning ? { reasoning } : {}),
    usage: usageOf(data?.usage),
    finishReason: finish(choice.finish_reason, toolCalls.length > 0),
    model: String(data?.model ?? model),
    ...(data?.warning ? { warning: String(data.warning) } : {})
  };
}

async function* stream(conn: Connection, request: ChatRequest): AsyncGenerator<StreamEvent> {
  const response = await requestStream(conn, {
    url: url(conn, quirksOf(conn).chatPath ?? "/chat/completions", request.model),
    headers: headers(conn),
    body: buildBody(conn, request, true),
    timeoutMs: request.timeoutMs
  });
  let text = "";
  let reasoning = "";
  let usage = emptyUsage();
  let reason: unknown = null;
  let model = request.model;
  const calls = new Map<number, { id: string; name: string; args: string }>();
  for await (const message of readSse(response, conn.kind)) {
    if (message.data === "[DONE]") break;
    let chunk: any;
    try {
      chunk = JSON.parse(message.data);
    } catch {
      continue;
    }
    if (chunk.model) model = String(chunk.model);
    if (chunk.usage) usage = usageOf(chunk.usage);
    const choice = chunk.choices?.[0];
    if (!choice) continue;
    const delta = choice.delta ?? {};
    const reasoningDelta = delta.reasoning_content ?? delta.reasoning;
    if (typeof reasoningDelta === "string" && reasoningDelta) {
      reasoning += reasoningDelta;
      yield { type: "reasoning", delta: reasoningDelta };
    }
    if (typeof delta.content === "string" && delta.content) {
      text += delta.content;
      yield { type: "text", delta: delta.content };
    }
    for (const call of delta.tool_calls ?? []) {
      const index = Number(call.index ?? 0);
      const current = calls.get(index) ?? { id: "", name: "", args: "" };
      if (call.id) current.id = String(call.id);
      if (call.function?.name) current.name += String(call.function.name);
      if (call.function?.arguments) current.args += String(call.function.arguments);
      calls.set(index, current);
    }
    if (choice.finish_reason) reason = choice.finish_reason;
    if (choice.usage) usage = usageOf(choice.usage);
  }
  const toolCalls = [...calls.entries()].sort(([a], [b]) => a - b).map(([index, call]) => ({
    id: call.id || `call_${index}`, name: decodeToolName(call.name), args: parseArgs(call.args)
  }));
  for (const call of toolCalls) yield { type: "tool_call", call };
  const think = splitThink(text);
  const fullReasoning = reasoning || think.reasoning;
  yield {
    type: "done",
    response: {
      text: think.text, toolCalls, ...(fullReasoning ? { reasoning: fullReasoning } : {}), usage,
      finishReason: finish(reason, toolCalls.length > 0), model
    }
  };
}

export const openAiAdapter: Adapter = {
  protocol: "openai",
  async chat(conn, request) {
    const data = await requestJson(conn, {
      url: url(conn, quirksOf(conn).chatPath ?? "/chat/completions", request.model),
      headers: headers(conn),
      body: buildBody(conn, request, false),
      timeoutMs: request.timeoutMs
    });
    return parseChat(data, request.model);
  },
  stream,
  async embed(conn, request) {
    const path = quirksOf(conn).embeddingsPath === null ? null : quirksOf(conn).embeddingsPath ?? "/embeddings";
    if (!path) throw new LlmError("bad_request", `${conn.kind} no ofrece embeddings.`);
    const data = await requestJson(conn, { url: url(conn, path, request.model), headers: headers(conn), body: { model: request.model, input: request.input }, timeoutMs: request.timeoutMs });
    const rows: any[] = Array.isArray(data?.data) ? [...data.data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0)) : [];
    return { vectors: rows.map((row) => row.embedding as number[]), usage: usageOf(data?.usage), model: String(data?.model ?? request.model) };
  },
  async listModels(conn): Promise<DiscoveredModel[]> {
    const q = quirksOf(conn);
    if (q.modelsPath === null) return [];
    const data = await requestJson(conn, { url: url(conn, q.modelsPath ?? "/models"), headers: headers(conn), timeoutMs: Math.min(conn.timeoutMs, 15_000) });
    const rows: any[] = Array.isArray(data?.data) ? data.data : Array.isArray(data?.models) ? data.models : [];
    return rows.map((row) => ({
      id: String(row.id ?? row.name ?? row.model),
      ...(row.owned_by ? { ownedBy: String(row.owned_by) } : {}),
      ...(row.context_length ?? row.context_window ?? row.max_model_len
        ? { contextWindow: Number(row.context_length ?? row.context_window ?? row.max_model_len) }
        : {}),
      ...(row.supports_image_in !== undefined || row.supports_reasoning !== undefined
        ? { capabilities: { ...(row.supports_image_in !== undefined ? { vision: Boolean(row.supports_image_in) } : {}), ...(row.supports_reasoning !== undefined ? { reasoning: Boolean(row.supports_reasoning) } : {}) } }
        : {})
    }));
  }
};
