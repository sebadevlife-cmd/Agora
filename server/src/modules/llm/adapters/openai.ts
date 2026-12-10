import { classifyHttpError, LlmError } from "../errors.ts";
import { getKind, type OpenAiQuirks } from "../kinds.ts";
import { readSse, requestJson, requestStream, scrubber, trimSlash } from "../http.ts";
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
  if (conn.kind === "subq") {
    const turnMessages = request.messages.filter(message => message.role !== "tool").map(message => ({
      role: message.role,
      content: typeof message.content === "string" ? message.content : message.content.map(part)
    }));
    return {
      model: request.model, messages: [...(request.system ? [{ role: "system", content: request.system }] : []), ...turnMessages],
      store: false, reasoning_effort: request.reasoningEffort === "low" || request.reasoningEffort === "max" ? request.reasoningEffort : "high",
      ...(request.maxTokens && request.maxTokens > 16000 ? { max_tokens: request.maxTokens } : {}),
      ...(request.responseFormat?.type === "json_schema" ? { response_format: { type: "json_schema", json_schema: {
        name: request.responseFormat.name, schema: request.responseFormat.schema, strict: true
      } } } : {})
    };
  }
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

/**
 * Codex y GPT-6 Luna no completan un turno con tools en /v1/chat/completions:
 * el plan de ChatGPT/Codex responde en /v1/responses. El resto de los
 * OpenAI-compatibles (GLM, Ollama, la API de plataforma) sigue en chat.
 */
export function usesResponses(conn: Connection, model: string): boolean {
  if (conn.kind === "subq") return true;
  if (conn.kind !== "openai") return false;
  const forced = quirksOf(conn).responses;
  if (forced === false) return false;
  if (forced === true) return true;
  return /codex/i.test(model) || /^gpt-6-luna(?:$|[-.])/i.test(model);
}

const needsResponses = (error: unknown) =>
  error instanceof LlmError && `${error.detail} ${error.message}`.includes("v1/responses");

function instructions(request: ChatRequest, q: OpenAiQuirks): string {
  let system = request.system ?? "";
  for (const message of request.messages) if (message.role === "system") system += `${system ? "\n\n" : ""}${message.content}`;
  if (request.responseFormat?.type === "json_schema" && !q.jsonSchema) {
    system += `\n\nRespondé únicamente con JSON válido (json) que cumpla este esquema:\n${JSON.stringify(request.responseFormat.schema)}`;
  } else if (request.responseFormat?.type === "json" && !/json/i.test(system)) {
    system += "\n\nRespondé únicamente con un objeto JSON válido.";
  }
  return system.trim();
}

function responseInput(request: ChatRequest): unknown[] {
  const items: unknown[] = [];
  for (const message of request.messages) {
    if (message.role === "system") continue;
    if (message.role === "tool") {
      items.push({ type: "function_call_output", call_id: message.toolCallId, output: message.content });
    } else if (message.role === "assistant") {
      if (message.content) items.push({ role: "assistant", content: message.content });
      for (const call of message.toolCalls ?? []) {
        items.push({ type: "function_call", call_id: call.id, name: encodeToolName(call.name), arguments: JSON.stringify(call.args ?? {}) });
      }
    } else if (typeof message.content === "string") {
      items.push({ role: "user", content: message.content });
    } else {
      items.push({
        role: "user",
        content: message.content.map((item) => item.type === "text"
          ? { type: "input_text", text: item.text }
          : { type: "input_image", image_url: item.data ? `data:${item.mediaType};base64,${item.data}` : item.url })
      });
    }
  }
  return items;
}

export function buildResponsesBody(conn: Connection, request: ChatRequest, stream: boolean): Record<string, unknown> {
  const q = quirksOf(conn);
  const body: Record<string, unknown> = { model: request.model, input: responseInput(request), store: false };
  const system = instructions(request, q);
  if (system) body.instructions = system;
  if (request.temperature !== undefined && !(q.noTemperature?.test(request.model))) {
    body.temperature = q.temperatureRange
      ? Math.min(q.temperatureRange[1], Math.max(q.temperatureRange[0], request.temperature))
      : request.temperature;
  }
  if (request.maxTokens) body.max_output_tokens = request.maxTokens;
  if (request.tools?.length) {
    body.tools = request.tools.map((tool) => ({
      type: "function", name: encodeToolName(tool.name), description: tool.description, parameters: tool.parameters
    }));
    if (request.toolChoice) {
      body.tool_choice = typeof request.toolChoice === "string"
        ? request.toolChoice
        : { type: "function", name: encodeToolName(request.toolChoice.name) };
    }
  }
  if (request.responseFormat) {
    body.text = {
      format: request.responseFormat.type === "json_schema" && q.jsonSchema
        ? { type: "json_schema", name: request.responseFormat.name, schema: request.responseFormat.schema, strict: request.responseFormat.strict ?? false }
        : { type: "json_object" }
    };
  }
  if (request.reasoningEffort) body.reasoning = { effort: request.reasoningEffort };
  if (stream) body.stream = true;
  Object.assign(body, (conn.options.extraBody as Record<string, unknown>) ?? {}, request.extra ?? {});
  for (const param of q.stripParams ?? []) delete body[param];
  return body;
}

/** Texto de una parte de Responses: string, {text}, {output_text} o {text:{value}}. */
function partText(part: any): string {
  if (typeof part === "string") return part;
  if (!part || typeof part !== "object") return "";
  if (typeof part.text === "string") return part.text;
  if (typeof part.output_text === "string") return part.output_text;
  if (typeof part.value === "string") return part.value;
  if (part.text && typeof part.text === "object" && typeof part.text.value === "string") return part.text.value;
  if (typeof part.content === "string") return part.content;
  return "";
}

/** El razonamiento nunca entra al texto visible, aunque venga dentro de un mensaje. */
const REASONING_PARTS = new Set(["reasoning", "reasoning_text", "summary_text", "thinking"]);

function visibleText(content: any): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((part) => !REASONING_PARTS.has(String(part?.type ?? "")))
      .map(partText)
      .join("");
  }
  return partText(content);
}

function reasoningText(item: any): string {
  const parts = [
    ...(Array.isArray(item?.summary) ? item.summary : []),
    ...(Array.isArray(item?.content) ? item.content : [])
  ];
  if (parts.length) return parts.map(partText).join("");
  return partText(item?.summary ?? item?.content ?? item);
}

export function parseResponses(data: any, model: string): ChatResponse {
  const output: any[] = Array.isArray(data?.output) ? data.output : [];
  let text = "";
  let reasoning = "";
  const toolCalls: ToolCall[] = [];
  for (const item of output) {
    const type = String(item?.type ?? "");
    if (type === "message" || type === "output_text" || type === "text" || (!type && (item?.role === "assistant" || item?.content !== undefined))) {
      // Savant puede devolver content como texto plano o como partes; los dos casos cuentan.
      text += type === "output_text" || type === "text" ? partText(item) : visibleText(item?.content);
    } else if (type === "reasoning" || type === "reasoning_text") {
      reasoning += reasoningText(item);
    } else if (item?.type === "function_call") {
      toolCalls.push({
        id: String(item.call_id ?? item.id ?? `call_${toolCalls.length}`),
        name: decodeToolName(String(item.name ?? "")),
        args: parseArgs(item.arguments)
      });
    }
  }
  if (!text) {
    const aggregated = data?.output_text;
    if (typeof aggregated === "string") text = aggregated;
    else if (Array.isArray(aggregated)) text = aggregated.map(partText).join("");
  }
  const usage = data?.usage ?? {};
  const incomplete = data?.incomplete_details?.reason ?? data?.status;
  return {
    text,
    toolCalls,
    ...(reasoning ? { reasoning } : {}),
    usage: {
      inputTokens: Number(usage.input_tokens ?? 0),
      outputTokens: Number(usage.output_tokens ?? 0),
      ...(usage.output_tokens_details?.reasoning_tokens ? { reasoningTokens: Number(usage.output_tokens_details.reasoning_tokens) } : {}),
      ...(usage.input_tokens_details?.cached_tokens ? { cachedInputTokens: Number(usage.input_tokens_details.cached_tokens) } : {})
    },
    finishReason: toolCalls.length ? "tool_calls" : incomplete === "max_output_tokens" || incomplete === "length" ? "length" : "stop",
    model: String(data?.model ?? model)
  };
}

/** El access_token de Codex (empieza con eyJ) no tiene api.responses.write en api.openai.com. La suscripción habla con el backend de ChatGPT. */
function subscriptionCall(conn: Connection): { url: string; headers: Record<string, string> } | null {
  const token = conn.apiKey?.trim() ?? "";
  if (conn.kind !== "openai" || !token.startsWith("eyJ")) return null;
  let account = "";
  try {
    const payload = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"));
    const auth = payload?.["https://api.openai.com/auth"] ?? {};
    account = String(auth.chatgpt_account_id ?? auth.chatgpt_account_user_id ?? "");
  } catch {
    account = "";
  }
  return {
    url: "https://chatgpt.com/backend-api/codex/responses",
    headers: {
      authorization: `Bearer ${token}`,
      ...(account ? { "ChatGPT-Account-Id": account } : {}),
      "OpenAI-Beta": "responses=v1",
      originator: "agora"
    }
  };
}

function responseTarget(conn: Connection): { url: string; headers: Record<string, string> } {
  return subscriptionCall(conn) ?? { url: url(conn, "/responses"), headers: headers(conn) };
}

async function responsesChat(conn: Connection, request: ChatRequest): Promise<ChatResponse> {
  const target = responseTarget(conn);
  const data = await requestJson(conn, {
    url: target.url,
    headers: target.headers,
    body: buildResponsesBody(conn, request, false),
    timeoutMs: request.timeoutMs
  });
  if (data?.error || data?.status === "failed") throw classifyHttpError(400, data, null, scrubber(conn), conn.kind);
  return parseResponses(data, request.model);
}

async function* stream(conn: Connection, request: ChatRequest): AsyncGenerator<StreamEvent> {
  if (usesResponses(conn, request.model)) {
    yield* streamResponses(conn, request);
    return;
  }
  let response: Response;
  try {
    response = await requestStream(conn, {
      url: url(conn, quirksOf(conn).chatPath ?? "/chat/completions", request.model),
      headers: headers(conn),
      body: buildBody(conn, request, true),
      timeoutMs: request.timeoutMs
    });
  } catch (error) {
    if (!needsResponses(error)) throw error;
    yield* streamResponses(conn, request);
    return;
  }
  yield* streamChatEvents(response, conn, request);
}

async function* streamResponses(conn: Connection, request: ChatRequest): AsyncGenerator<StreamEvent> {
  const target = responseTarget(conn);
  const response = await requestStream(conn, {
    url: target.url,
    headers: target.headers,
    body: buildResponsesBody(conn, request, true),
    timeoutMs: request.timeoutMs
  });
  let text = "";
  let reasoning = "";
  let finalData: any = null;
  const calls = new Map<string, { id: string; name: string; args: string }>();
  for await (const message of readSse(response, conn.kind)) {
    if (message.data === "[DONE]") break;
    let chunk: any;
    try {
      chunk = JSON.parse(message.data);
    } catch {
      continue;
    }
    const type = message.event !== "message" ? message.event : String(chunk.type ?? "");
    if (type === "error" || chunk.error) throw classifyHttpError(400, chunk, null, scrubber(conn), conn.kind);
    if (type === "response.output_text.delta" && typeof chunk.delta === "string" && chunk.delta) {
      text += chunk.delta;
      yield { type: "text", delta: chunk.delta };
    } else if ((type === "response.reasoning_text.delta" || type === "response.reasoning_summary_text.delta") && typeof chunk.delta === "string" && chunk.delta) {
      reasoning += chunk.delta;
      yield { type: "reasoning", delta: chunk.delta };
    } else if (type === "response.output_item.added" && chunk.item?.type === "function_call") {
      const id = String(chunk.item.call_id ?? chunk.item.id ?? `call_${calls.size}`);
      calls.set(id, { id, name: String(chunk.item.name ?? ""), args: "" });
    } else if (type === "response.function_call_arguments.delta" && typeof chunk.delta === "string") {
      const id = String(chunk.call_id ?? chunk.item_id ?? [...calls.keys()].at(-1) ?? "");
      const current = calls.get(id) ?? { id: id || `call_${calls.size}`, name: "", args: "" };
      current.args += chunk.delta;
      calls.set(current.id, current);
    } else if (type === "response.output_item.done" && chunk.item?.type === "function_call") {
      const id = String(chunk.item.call_id ?? chunk.item.id ?? `call_${calls.size}`);
      calls.set(id, { id, name: String(chunk.item.name ?? calls.get(id)?.name ?? ""), args: String(chunk.item.arguments ?? calls.get(id)?.args ?? "") });
    } else if (type === "response.completed" || type === "response.incomplete" || type === "response.failed") {
      finalData = chunk.response ?? chunk;
    }
  }
  if (finalData?.error || finalData?.status === "failed") throw classifyHttpError(400, finalData, null, scrubber(conn), conn.kind);
  const parsed = finalData ? parseResponses(finalData, request.model) : null;
  const toolCalls = parsed?.toolCalls.length ? parsed.toolCalls : [...calls.values()].map((call) => ({
    id: call.id, name: decodeToolName(call.name), args: parseArgs(call.args)
  }));
  for (const call of toolCalls) yield { type: "tool_call", call };
  const done = parsed ?? {
    text, toolCalls, ...(reasoning ? { reasoning } : {}), usage: emptyUsage(),
    finishReason: finish(null, toolCalls.length > 0), model: request.model
  };
  if (!parsed && reasoning && !done.reasoning) done.reasoning = reasoning;
  yield { type: "done", response: done };
}

async function* streamChatEvents(response: Response, conn: Connection, request: ChatRequest): AsyncGenerator<StreamEvent> {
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
    if (usesResponses(conn, request.model)) return responsesChat(conn, request);
    try {
      const data = await requestJson(conn, {
        url: url(conn, quirksOf(conn).chatPath ?? "/chat/completions", request.model),
        headers: headers(conn),
        body: buildBody(conn, request, false),
        timeoutMs: request.timeoutMs
      });
      const response = parseChat(data, request.model);
      if (conn.kind !== "subq") return response;
      if (!response.text.trim()) throw new LlmError("unavailable", "Savant no devolvió texto.", { provider: conn.kind });
      const { reasoning: _, ...visible } = response;
      return { ...visible, toolCalls: [] };
    } catch (error) {
      if (conn.kind === "subq" || !needsResponses(error)) throw error;
      return responsesChat(conn, request);
    }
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
