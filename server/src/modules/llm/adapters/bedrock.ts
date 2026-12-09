import { LlmError } from "../errors.ts";
import { readBinary, requestJson, requestStream, trimSlash } from "../http.ts";
import {
  decodeToolName, emptyUsage, encodeToolName, parseArgs,
  type Adapter, type ChatRequest, type ChatResponse, type Connection, type ContentPart, type FinishReason, type StreamEvent, type ToolCall, type Usage
} from "../types.ts";
import { decodeEventStream, signV4, type AwsCredentials } from "./aws.ts";

type BedrockAuth = { type: "sigv4"; credentials: AwsCredentials } | { type: "bearer"; token: string };

export function bedrockAuth(secret: string | undefined): BedrockAuth {
  const raw = (secret ?? "").trim();
  if (!raw) throw new LlmError("auth", "Falta la credencial de AWS.", { provider: "bedrock" });
  if (raw.startsWith("{")) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed.accessKeyId && parsed.secretAccessKey) {
        return { type: "sigv4", credentials: { accessKeyId: parsed.accessKeyId, secretAccessKey: parsed.secretAccessKey, sessionToken: parsed.sessionToken } };
      }
      if (parsed.apiKey) return { type: "bearer", token: String(parsed.apiKey) };
    } catch {
      // cae al error de abajo
    }
    throw new LlmError("auth", "La credencial de AWS no tiene accessKeyId/secretAccessKey.", { provider: "bedrock" });
  }
  const match = /^((?:AKIA|ASIA)[A-Z0-9]{12,}):([^:]+)(?::(.+))?$/.exec(raw);
  if (match) return { type: "sigv4", credentials: { accessKeyId: match[1]!, secretAccessKey: match[2]!, ...(match[3] ? { sessionToken: match[3] } : {}) } };
  return { type: "bearer", token: raw };
}

const region = (conn: Connection) => String(conn.options.region ?? "us-east-1");

function signed(conn: Connection, method: "GET" | "POST", url: string, body: string | undefined, service = "bedrock"): Record<string, string> {
  const auth = bedrockAuth(conn.apiKey);
  const base: Record<string, string> = body === undefined ? { accept: "application/json" } : { "content-type": "application/json", accept: "application/json" };
  if (auth.type === "bearer") return { ...base, authorization: `Bearer ${auth.token}` };
  // fetch pone Host solo (el mismo valor que se firmó).
  const { host: _host, ...headers } = signV4({ method, url, headers: base, body, region: region(conn), service, credentials: auth.credentials });
  return headers;
}

const IMAGE_FORMATS: Record<string, string> = { "image/png": "png", "image/jpeg": "jpeg", "image/jpg": "jpeg", "image/gif": "gif", "image/webp": "webp" };

const block = (item: ContentPart) => {
  if (item.type === "text") return { text: item.text };
  if (!item.data) throw new LlmError("bad_request", "Bedrock sólo acepta imágenes en base64.", { provider: "bedrock" });
  return { image: { format: IMAGE_FORMATS[item.mediaType] ?? "png", source: { bytes: item.data } } };
};

const RESPOND = "responder_json";

function body(conn: Connection, request: ChatRequest): Record<string, unknown> {
  const messages: Array<{ role: "user" | "assistant"; content: unknown[] }> = [];
  const push = (role: "user" | "assistant", content: unknown) => {
    const last = messages.at(-1);
    if (last && last.role === role) last.content.push(content);
    else messages.push({ role, content: [content] });
  };
  for (const message of request.messages) {
    if (message.role === "system") continue;
    if (message.role === "tool") {
      push("user", { toolResult: { toolUseId: message.toolCallId, content: [{ text: message.content }] } });
    } else if (message.role === "assistant") {
      if (message.content) push("assistant", { text: message.content });
      for (const call of message.toolCalls ?? []) push("assistant", { toolUse: { toolUseId: call.id, name: encodeToolName(call.name), input: call.args } });
    } else if (typeof message.content === "string") push("user", { text: message.content });
    else for (const item of message.content) push("user", block(item));
  }
  const system = [request.system, ...request.messages.filter((m) => m.role === "system").map((m) => m.content as string)].filter(Boolean).join("\n\n");
  const tools = (request.tools ?? []).map((tool) => ({ toolSpec: { name: encodeToolName(tool.name), description: tool.description, inputSchema: { json: tool.parameters } } }));
  let toolChoice: unknown;
  if (request.responseFormat) {
    tools.push({ toolSpec: { name: RESPOND, description: "Devolvé la respuesta final con este formato.", inputSchema: { json: request.responseFormat.type === "json_schema" ? request.responseFormat.schema : { type: "object" } } } });
    toolChoice = { tool: { name: RESPOND } };
  } else if (request.toolChoice && tools.length) {
    toolChoice = typeof request.toolChoice === "string"
      ? request.toolChoice === "required" ? { any: {} } : request.toolChoice === "auto" ? { auto: {} } : undefined
      : { tool: { name: encodeToolName(request.toolChoice.name) } };
  }
  return {
    messages,
    ...(system ? { system: [{ text: system }] } : {}),
    inferenceConfig: {
      ...(request.temperature !== undefined ? { temperature: Math.min(Math.max(request.temperature, 0), 1) } : {}),
      ...(request.maxTokens ? { maxTokens: request.maxTokens } : {})
    },
    ...(tools.length && request.toolChoice !== "none" ? { toolConfig: { tools, ...(toolChoice ? { toolChoice } : {}) } } : {}),
    ...((conn.options.extraBody as Record<string, unknown>) ?? {}),
    ...(request.extra ?? {})
  };
}

const finish = (reason: unknown, hasTools: boolean): FinishReason =>
  hasTools || reason === "tool_use" ? "tool_calls" : reason === "max_tokens" ? "length"
    : reason === "guardrail_intervened" || reason === "content_filtered" ? "content_filter" : "stop";

const usageOf = (raw: any): Usage => ({ inputTokens: Number(raw?.inputTokens ?? 0), outputTokens: Number(raw?.outputTokens ?? 0) });

function finalize(content: any[], reason: unknown, usage: Usage, model: string, structured: boolean): ChatResponse {
  let calls: ToolCall[] = content.filter((c) => c.toolUse).map((c) => ({ id: String(c.toolUse.toolUseId), name: decodeToolName(String(c.toolUse.name)), args: parseArgs(c.toolUse.input) }));
  let text = content.filter((c) => typeof c.text === "string").map((c) => c.text).join("").trim();
  const reasoning = content.map((c) => c.reasoningContent?.reasoningText?.text ?? c.reasoningContent?.text ?? "").join("").trim();
  if (structured) {
    const answer = calls.find((call) => call.name === RESPOND);
    if (answer) text = JSON.stringify(answer.args);
    calls = calls.filter((call) => call.name !== RESPOND);
  }
  if (reason === "guardrail_intervened" && !text && !calls.length) throw new LlmError("content_filter", "guardrail", { provider: "bedrock" });
  return { text, toolCalls: calls, ...(reasoning ? { reasoning } : {}), usage, finishReason: structured ? "stop" : finish(reason, calls.length > 0), model };
}

const runtimeUrl = (conn: Connection, model: string, action: string) => `${trimSlash(conn.baseUrl)}/model/${encodeURIComponent(model)}/${action}`;

async function* stream(conn: Connection, request: ChatRequest): AsyncGenerator<StreamEvent> {
  const url = runtimeUrl(conn, request.model, "converse-stream");
  const raw = JSON.stringify(body(conn, request));
  const response = await requestStream(conn, { url, rawBody: raw, headers: signed(conn, "POST", url, raw), timeoutMs: request.timeoutMs });
  const blocks: any[] = [];
  const partial = new Map<number, string>();
  let reason: unknown = null;
  let usage = emptyUsage();
  for await (const message of decodeEventStream(readBinary(response, conn.kind))) {
    const type = String(message.headers[":event-type"] ?? message.headers[":exception-type"] ?? "");
    let payload: any = {};
    try {
      payload = JSON.parse(message.payload.toString("utf8") || "{}");
    } catch {
      continue;
    }
    if (message.headers[":message-type"] === "exception") {
      const kind = /throttl/i.test(type) ? "rate_limit" : /unavailable|internal/i.test(type) ? "unavailable" : /validation/i.test(type) ? "bad_request" : "unavailable";
      throw new LlmError(kind, String(payload.message ?? type).slice(0, 200), { provider: conn.kind });
    }
    const index = Number(payload.contentBlockIndex ?? 0);
    if (type === "contentBlockStart" && payload.start?.toolUse) {
      blocks[index] = { toolUse: { toolUseId: payload.start.toolUse.toolUseId, name: payload.start.toolUse.name, input: {} } };
      partial.set(index, "");
    } else if (type === "contentBlockDelta") {
      const delta = payload.delta ?? {};
      if (typeof delta.text === "string") {
        blocks[index] = { text: (blocks[index]?.text ?? "") + delta.text };
        if (!request.responseFormat) yield { type: "text", delta: delta.text };
      } else if (delta.toolUse) {
        partial.set(index, (partial.get(index) ?? "") + String(delta.toolUse.input ?? ""));
      } else if (delta.reasoningContent?.text) {
        blocks[index] = { reasoningContent: { text: (blocks[index]?.reasoningContent?.text ?? "") + delta.reasoningContent.text } };
        yield { type: "reasoning", delta: delta.reasoningContent.text };
      }
    } else if (type === "contentBlockStop" && partial.has(index)) {
      blocks[index].toolUse.input = parseArgs(partial.get(index));
    } else if (type === "messageStop") {
      reason = payload.stopReason;
    } else if (type === "metadata") {
      usage = usageOf(payload.usage);
    }
  }
  const result = finalize(blocks.filter(Boolean), reason, usage, request.model, Boolean(request.responseFormat));
  for (const call of result.toolCalls) yield { type: "tool_call", call };
  if (request.responseFormat && result.text) yield { type: "text", delta: result.text };
  yield { type: "done", response: result };
}

export const bedrockAdapter: Adapter = {
  protocol: "bedrock",
  async chat(conn, request) {
    const url = runtimeUrl(conn, request.model, "converse");
    const raw = JSON.stringify(body(conn, request));
    const data = await requestJson(conn, { url, rawBody: raw, headers: signed(conn, "POST", url, raw), timeoutMs: request.timeoutMs });
    return finalize(data?.output?.message?.content ?? [], data?.stopReason, usageOf(data?.usage), request.model, Boolean(request.responseFormat));
  },
  stream,
  async embed(conn, request) {
    const vectors: number[][] = [];
    let inputTokens = 0;
    for (const text of request.input) {
      const url = runtimeUrl(conn, request.model, "invoke");
      const raw = JSON.stringify({ inputText: text });
      const data = await requestJson(conn, { url, rawBody: raw, headers: signed(conn, "POST", url, raw), timeoutMs: request.timeoutMs });
      vectors.push(data?.embedding ?? []);
      inputTokens += Number(data?.inputTextTokenCount ?? 0);
    }
    return { vectors, usage: { inputTokens, outputTokens: 0 }, model: request.model };
  },
  async listModels(conn) {
    const url = String(conn.options.controlPlaneUrl ?? `https://bedrock.${region(conn)}.amazonaws.com`).replace(/\/+$/, "") + "/foundation-models";
    const data = await requestJson(conn, { method: "GET", url, headers: signed(conn, "GET", url, undefined), timeoutMs: Math.min(conn.timeoutMs, 15_000) });
    return (data?.modelSummaries ?? []).map((row: any) => ({
      id: String(row.modelId),
      ...(row.modelName ? { name: String(row.modelName) } : {}),
      capabilities: {
        vision: (row.inputModalities ?? []).includes("IMAGE"),
        embeddings: (row.outputModalities ?? []).includes("EMBEDDING"),
        streaming: Boolean(row.responseStreamingSupported)
      }
    }));
  }
};
