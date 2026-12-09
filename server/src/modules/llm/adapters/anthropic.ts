import { LlmError } from "../errors.ts";
import { readSse, requestJson, requestStream, trimSlash } from "../http.ts";
import {
  decodeToolName, emptyUsage, encodeToolName, parseArgs,
  type Adapter, type ChatRequest, type ChatResponse, type Connection, type ContentPart, type FinishReason, type StreamEvent, type ToolCall, type Usage
} from "../types.ts";

const RESPOND = "responder_json";

function headers(conn: Connection): Record<string, string> {
  const base: Record<string, string> = { "anthropic-version": String(conn.options.anthropicVersion ?? "2023-06-01") };
  if (!conn.apiKey) return base;
  // Los endpoints Anthropic-compatibles (Z.ai, DeepSeek) aceptan el token como Bearer.
  return conn.kind === "anthropic"
    ? { ...base, "x-api-key": conn.apiKey }
    : { ...base, "x-api-key": conn.apiKey, authorization: `Bearer ${conn.apiKey}` };
}

const block = (item: ContentPart) =>
  item.type === "text"
    ? { type: "text", text: item.text }
    : { type: "image", source: item.data ? { type: "base64", media_type: item.mediaType, data: item.data } : { type: "url", url: item.url } };

function messages(request: ChatRequest) {
  const out: Array<{ role: "user" | "assistant"; content: unknown[] }> = [];
  const push = (role: "user" | "assistant", content: unknown) => {
    const last = out.at(-1);
    if (last && last.role === role) last.content.push(content);
    else out.push({ role, content: [content] });
  };
  for (const message of request.messages) {
    if (message.role === "system") continue;
    if (message.role === "tool") push("user", { type: "tool_result", tool_use_id: message.toolCallId, content: message.content });
    else if (message.role === "assistant") {
      if (message.reasoning && message.toolCalls?.some((call) => call.meta?.thinkingSignature)) {
        push("assistant", { type: "thinking", thinking: message.reasoning, signature: message.toolCalls.find((call) => call.meta?.thinkingSignature)!.meta!.thinkingSignature });
      }
      if (message.content) push("assistant", { type: "text", text: message.content });
      for (const call of message.toolCalls ?? []) push("assistant", { type: "tool_use", id: call.id, name: encodeToolName(call.name), input: call.args });
    } else if (typeof message.content === "string") push("user", { type: "text", text: message.content });
    else for (const item of message.content) push("user", block(item));
  }
  return out;
}

function body(conn: Connection, request: ChatRequest, stream: boolean): Record<string, unknown> {
  const system = [request.system, ...request.messages.filter((m) => m.role === "system").map((m) => m.content as string)].filter(Boolean).join("\n\n");
  const tools = (request.tools ?? []).map((tool) => ({ name: encodeToolName(tool.name), description: tool.description, input_schema: tool.parameters }));
  let toolChoice: unknown;
  // Salida estructurada: una tool forzada con el esquema pedido.
  if (request.responseFormat) {
    const schema = request.responseFormat.type === "json_schema" ? request.responseFormat.schema : { type: "object" };
    tools.push({ name: RESPOND, description: "Devolvé la respuesta final con este formato.", input_schema: schema });
    toolChoice = { type: "tool", name: RESPOND };
  } else if (request.toolChoice && tools.length) {
    toolChoice = typeof request.toolChoice === "string"
      ? { type: request.toolChoice === "required" ? "any" : request.toolChoice }
      : { type: "tool", name: encodeToolName(request.toolChoice.name) };
  }
  return {
    model: request.model,
    max_tokens: request.maxTokens ?? Number(conn.defaults.maxTokens ?? 4096),
    ...(request.temperature !== undefined ? { temperature: Math.min(Math.max(request.temperature, 0), 1) } : {}),
    ...(system ? { system } : {}),
    messages: messages(request),
    ...(tools.length ? { tools } : {}),
    ...(toolChoice ? { tool_choice: toolChoice } : {}),
    ...(stream ? { stream: true } : {}),
    ...((conn.options.extraBody as Record<string, unknown>) ?? {}),
    ...(request.extra ?? {})
  };
}

const finish = (reason: unknown, hasTools: boolean): FinishReason =>
  hasTools || reason === "tool_use" ? "tool_calls" : reason === "max_tokens" ? "length" : reason === "refusal" ? "content_filter" : "stop";

const usageOf = (raw: any, prev: Usage = emptyUsage()): Usage => ({
  inputTokens: Number(raw?.input_tokens ?? prev.inputTokens) + Number(raw?.cache_read_input_tokens ?? 0) + Number(raw?.cache_creation_input_tokens ?? 0),
  outputTokens: Number(raw?.output_tokens ?? prev.outputTokens),
  ...(raw?.cache_read_input_tokens ? { cachedInputTokens: Number(raw.cache_read_input_tokens) } : {})
});

function finalize(blocks: any[], reason: unknown, usage: Usage, model: string, structured: boolean): ChatResponse {
  let toolCalls: ToolCall[] = blocks.filter((b) => b.type === "tool_use").map((b) => ({ id: String(b.id), name: decodeToolName(String(b.name)), args: parseArgs(b.input) }));
  let text = blocks.filter((b) => b.type === "text").map((b) => String(b.text)).join("").trim();
  const thinking = blocks.filter((b) => b.type === "thinking");
  const reasoning = thinking.map((b) => String(b.thinking ?? "")).join("\n").trim();
  const signature = thinking.find((b) => b.signature)?.signature;
  if (structured) {
    const answer = toolCalls.find((call) => call.name === RESPOND);
    if (answer) text = JSON.stringify(answer.args);
    toolCalls = toolCalls.filter((call) => call.name !== RESPOND);
  }
  if (signature && toolCalls.length) toolCalls[0] = { ...toolCalls[0]!, meta: { thinkingSignature: signature } };
  return {
    text, toolCalls, ...(reasoning ? { reasoning } : {}), usage,
    finishReason: structured ? "stop" : finish(reason, toolCalls.length > 0), model
  };
}

async function* stream(conn: Connection, request: ChatRequest): AsyncGenerator<StreamEvent> {
  const response = await requestStream(conn, {
    url: `${trimSlash(conn.baseUrl)}/v1/messages`, headers: headers(conn), body: body(conn, request, true), timeoutMs: request.timeoutMs
  });
  const blocks: any[] = [];
  const partial = new Map<number, string>();
  let usage = emptyUsage();
  let reason: unknown = null;
  let model = request.model;
  for await (const message of readSse(response, conn.kind)) {
    let event: any;
    try {
      event = JSON.parse(message.data);
    } catch {
      continue;
    }
    switch (event.type) {
      case "message_start":
        usage = usageOf(event.message?.usage);
        model = String(event.message?.model ?? model);
        break;
      case "content_block_start":
        blocks[event.index] = { ...event.content_block };
        if (event.content_block?.type === "tool_use") partial.set(event.index, "");
        break;
      case "content_block_delta": {
        const target = blocks[event.index] ?? (blocks[event.index] = { type: "text", text: "" });
        const delta = event.delta ?? {};
        if (delta.type === "text_delta") {
          target.text = (target.text ?? "") + delta.text;
          if (!request.responseFormat) yield { type: "text", delta: String(delta.text) };
        } else if (delta.type === "input_json_delta") {
          partial.set(event.index, (partial.get(event.index) ?? "") + String(delta.partial_json ?? ""));
        } else if (delta.type === "thinking_delta") {
          target.thinking = (target.thinking ?? "") + delta.thinking;
          yield { type: "reasoning", delta: String(delta.thinking) };
        } else if (delta.type === "signature_delta") {
          target.signature = delta.signature;
        }
        break;
      }
      case "content_block_stop":
        if (partial.has(event.index)) blocks[event.index].input = parseArgs(partial.get(event.index));
        break;
      case "message_delta":
        reason = event.delta?.stop_reason ?? reason;
        usage = { ...usage, outputTokens: Number(event.usage?.output_tokens ?? usage.outputTokens) };
        break;
      case "error": {
        const type = String(event.error?.type ?? "");
        const kind = type === "overloaded_error" || type === "api_error" ? "unavailable" : type === "rate_limit_error" ? "rate_limit" : "bad_request";
        throw new LlmError(kind, String(event.error?.message ?? "").slice(0, 200), { provider: conn.kind });
      }
    }
  }
  const result = finalize(blocks.filter(Boolean), reason, usage, model, Boolean(request.responseFormat));
  for (const call of result.toolCalls) yield { type: "tool_call", call };
  if (request.responseFormat && result.text) yield { type: "text", delta: result.text };
  yield { type: "done", response: result };
}

export const anthropicAdapter: Adapter = {
  protocol: "anthropic",
  async chat(conn, request) {
    const data = await requestJson(conn, {
      url: `${trimSlash(conn.baseUrl)}/v1/messages`, headers: headers(conn), body: body(conn, request, false), timeoutMs: request.timeoutMs
    });
    return finalize(Array.isArray(data?.content) ? data.content : [], data?.stop_reason, usageOf(data?.usage), String(data?.model ?? request.model), Boolean(request.responseFormat));
  },
  stream,
  async listModels(conn) {
    const data = await requestJson(conn, { url: `${trimSlash(conn.baseUrl)}/v1/models?limit=1000`, headers: headers(conn), timeoutMs: Math.min(conn.timeoutMs, 15_000) });
    return (Array.isArray(data?.data) ? data.data : []).map((row: any) => ({ id: String(row.id), ...(row.display_name ? { name: String(row.display_name) } : {}) }));
  }
};
