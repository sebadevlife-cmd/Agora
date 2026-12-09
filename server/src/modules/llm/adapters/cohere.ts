import { readSse, requestJson, requestStream, trimSlash } from "../http.ts";
import {
  decodeToolName, emptyUsage, encodeToolName, parseArgs,
  type Adapter, type ChatRequest, type ChatResponse, type Connection, type ContentPart, type FinishReason, type StreamEvent, type ToolCall, type Usage
} from "../types.ts";

const headers = (conn: Connection): Record<string, string> => (conn.apiKey ? { authorization: `Bearer ${conn.apiKey}` } : {});

const part = (item: ContentPart) =>
  item.type === "text" ? { type: "text", text: item.text } : { type: "image_url", image_url: { url: item.data ? `data:${item.mediaType};base64,${item.data}` : item.url } };

function body(conn: Connection, request: ChatRequest, stream: boolean): Record<string, unknown> {
  const messages: unknown[] = [];
  if (request.system) messages.push({ role: "system", content: request.system });
  for (const message of request.messages) {
    if (message.role === "system") messages.push({ role: "system", content: message.content });
    else if (message.role === "tool") messages.push({ role: "tool", tool_call_id: message.toolCallId, content: [{ type: "document", document: { data: message.content } }] });
    else if (message.role === "assistant") {
      messages.push({
        role: "assistant",
        ...(message.content ? { content: message.content } : {}),
        ...(message.toolCalls?.length
          ? {
            tool_plan: message.reasoning || "Uso las herramientas necesarias.",
            tool_calls: message.toolCalls.map((call) => ({ id: call.id, type: "function", function: { name: encodeToolName(call.name), arguments: JSON.stringify(call.args) } }))
          }
          : {})
      });
    } else messages.push({ role: "user", content: typeof message.content === "string" ? message.content : message.content.map(part) });
  }
  return {
    model: request.model,
    messages,
    ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
    ...(request.maxTokens ? { max_tokens: request.maxTokens } : {}),
    ...(request.tools?.length
      ? { tools: request.tools.map((tool) => ({ type: "function", function: { name: encodeToolName(tool.name), description: tool.description, parameters: tool.parameters } })) }
      : {}),
    ...(request.toolChoice === "required" ? { tool_choice: "REQUIRED" } : request.toolChoice === "none" ? { tool_choice: "NONE" } : {}),
    ...(request.responseFormat
      ? { response_format: request.responseFormat.type === "json_schema" ? { type: "json_object", json_schema: request.responseFormat.schema } : { type: "json_object" } }
      : {}),
    ...(stream ? { stream: true } : {}),
    ...((conn.options.extraBody as Record<string, unknown>) ?? {}),
    ...(request.extra ?? {})
  };
}

const usageOf = (raw: any): Usage => ({
  inputTokens: Number(raw?.tokens?.input_tokens ?? raw?.billed_units?.input_tokens ?? 0),
  outputTokens: Number(raw?.tokens?.output_tokens ?? raw?.billed_units?.output_tokens ?? 0)
});

const finish = (reason: unknown, hasTools: boolean): FinishReason =>
  hasTools || reason === "TOOL_CALL" ? "tool_calls" : reason === "MAX_TOKENS" ? "length" : reason === "ERROR_TOXIC" ? "content_filter" : "stop";

const calls = (raw: any[]): ToolCall[] =>
  (raw ?? []).map((call, index) => ({ id: String(call.id ?? `call_${index}`), name: decodeToolName(String(call.function?.name ?? "")), args: parseArgs(call.function?.arguments) }));

async function* stream(conn: Connection, request: ChatRequest): AsyncGenerator<StreamEvent> {
  const response = await requestStream(conn, { url: `${trimSlash(conn.baseUrl)}/v2/chat`, headers: headers(conn), body: body(conn, request, true), timeoutMs: request.timeoutMs });
  let text = "";
  let plan = "";
  let reason: unknown = null;
  let usage = emptyUsage();
  const pending = new Map<number, { id: string; name: string; args: string }>();
  for await (const message of readSse(response, conn.kind)) {
    let event: any;
    try {
      event = JSON.parse(message.data);
    } catch {
      continue;
    }
    const delta = event.delta?.message ?? {};
    switch (event.type) {
      case "content-delta": {
        const chunk = String(delta.content?.text ?? "");
        if (chunk) {
          text += chunk;
          yield { type: "text", delta: chunk };
        }
        break;
      }
      case "tool-plan-delta":
        plan += String(delta.tool_plan ?? "");
        yield { type: "reasoning", delta: String(delta.tool_plan ?? "") };
        break;
      case "tool-call-start":
        pending.set(Number(event.index ?? pending.size), {
          id: String(delta.tool_calls?.id ?? ""), name: String(delta.tool_calls?.function?.name ?? ""), args: String(delta.tool_calls?.function?.arguments ?? "")
        });
        break;
      case "tool-call-delta": {
        const current = pending.get(Number(event.index ?? 0));
        if (current) current.args += String(delta.tool_calls?.function?.arguments ?? "");
        break;
      }
      case "message-end":
        reason = event.delta?.finish_reason;
        usage = usageOf(event.delta?.usage);
        break;
    }
  }
  const toolCalls = [...pending.entries()].sort(([a], [b]) => a - b).map(([index, call]) => ({ id: call.id || `call_${index}`, name: decodeToolName(call.name), args: parseArgs(call.args) }));
  for (const call of toolCalls) yield { type: "tool_call", call };
  yield { type: "done", response: { text, toolCalls, ...(plan ? { reasoning: plan } : {}), usage, finishReason: finish(reason, toolCalls.length > 0), model: request.model } };
}

export const cohereAdapter: Adapter = {
  protocol: "cohere",
  async chat(conn, request): Promise<ChatResponse> {
    const data = await requestJson(conn, { url: `${trimSlash(conn.baseUrl)}/v2/chat`, headers: headers(conn), body: body(conn, request, false), timeoutMs: request.timeoutMs });
    const toolCalls = calls(data?.message?.tool_calls);
    const text = (data?.message?.content ?? []).filter((c: any) => c.type === "text").map((c: any) => String(c.text)).join("");
    const plan = String(data?.message?.tool_plan ?? "");
    return { text, toolCalls, ...(plan ? { reasoning: plan } : {}), usage: usageOf(data?.usage), finishReason: finish(data?.finish_reason, toolCalls.length > 0), model: request.model };
  },
  stream,
  async embed(conn, request) {
    const data = await requestJson(conn, {
      url: `${trimSlash(conn.baseUrl)}/v2/embed`, headers: headers(conn),
      body: { model: request.model, texts: request.input, input_type: "search_document", embedding_types: ["float"] }, timeoutMs: request.timeoutMs
    });
    return { vectors: data?.embeddings?.float ?? [], usage: { inputTokens: Number(data?.meta?.billed_units?.input_tokens ?? 0), outputTokens: 0 }, model: request.model };
  },
  async listModels(conn) {
    const data = await requestJson(conn, { url: `${trimSlash(conn.baseUrl)}/v1/models?page_size=1000`, headers: headers(conn), timeoutMs: Math.min(conn.timeoutMs, 15_000) });
    return (data?.models ?? []).map((row: any) => ({
      id: String(row.name),
      ...(row.context_length ? { contextWindow: Number(row.context_length) } : {}),
      capabilities: { embeddings: (row.endpoints ?? []).includes("embed"), vision: Boolean(row.features?.includes?.("vision")) }
    }));
  }
};
