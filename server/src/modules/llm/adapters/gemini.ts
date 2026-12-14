import { createSign } from "node:crypto";
import { classifyHttpError, classifyNetworkError, LlmError } from "../errors.ts";
import { readSse, requestJson, requestStream, scrubber, trimSlash } from "../http.ts";
import {
  decodeToolName, emptyUsage, encodeToolName,
  type Adapter, type ChatRequest, type ChatResponse, type Connection, type ContentPart, type FinishReason, type StreamEvent, type ToolCall, type Usage
} from "../types.ts";

// --- Autenticación ---------------------------------------------------------

interface ServiceAccount {
  client_email: string;
  private_key: string;
  token_uri?: string;
}

const tokens = new Map<string, { token: string; expiresAt: number }>();
const b64url = (value: string | Buffer) => Buffer.from(value).toString("base64url");

/** Canjea una cuenta de servicio por un access token (JWT RS256, flujo jwt-bearer). */
async function serviceAccountToken(conn: Connection, account: ServiceAccount): Promise<string> {
  const tokenUri = account.token_uri ?? "https://oauth2.googleapis.com/token";
  const key = `${account.client_email}|${tokenUri}`;
  const cached = tokens.get(key);
  if (cached && cached.expiresAt > Date.now() + 60_000) return cached.token;
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${b64url(JSON.stringify({
    iss: account.client_email, scope: "https://www.googleapis.com/auth/cloud-platform", aud: tokenUri, iat: now, exp: now + 3600
  }))}`;
  const signature = createSign("RSA-SHA256").update(unsigned).sign(account.private_key).toString("base64url");
  let response: Response;
  try {
    response = await fetch(tokenUri, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${unsigned}.${signature}` }),
      signal: AbortSignal.timeout(15_000)
    });
  } catch (error) {
    throw classifyNetworkError(error, conn.kind);
  }
  const data: any = await response.json().catch(() => ({}));
  if (!response.ok || !data.access_token) throw classifyHttpError(response.ok ? 401 : response.status, data, response.headers, scrubber(conn), conn.kind);
  tokens.set(key, { token: String(data.access_token), expiresAt: Date.now() + Number(data.expires_in ?? 3600) * 1000 });
  return String(data.access_token);
}

async function authHeaders(conn: Connection): Promise<Record<string, string>> {
  if (!conn.apiKey) return {};
  if (conn.protocol === "gemini") return { "x-goog-api-key": conn.apiKey.trim() };
  const trimmed = conn.apiKey.trim();
  if (trimmed.startsWith("{")) {
    let account: ServiceAccount;
    try {
      account = JSON.parse(trimmed);
    } catch {
      throw new LlmError("auth", "La credencial de Vertex no es un JSON válido.", { provider: conn.kind });
    }
    return { authorization: `Bearer ${await serviceAccountToken(conn, account)}` };
  }
  return { authorization: `Bearer ${trimmed}` };
}

function endpoint(conn: Connection, model: string, method: string): string {
  const base = trimSlash(conn.baseUrl);
  if (conn.protocol === "vertex") {
    const project = String(conn.options.project ?? "");
    const location = String(conn.options.location ?? "us-central1");
    if (!project) throw new LlmError("bad_request", "Falta options.project para Vertex AI.", { provider: conn.kind });
    return `${base}/v1/projects/${project}/locations/${location}/publishers/google/models/${encodeURIComponent(model)}:${method}`;
  }
  return `${base}/v1beta/models/${encodeURIComponent(model)}:${method}`;
}

// --- Formato ---------------------------------------------------------------

const KEEP = new Set(["type", "description", "properties", "required", "items", "enum", "format", "nullable", "anyOf", "minItems", "maxItems", "minimum", "maximum", "minLength", "maxLength", "title"]);

/** Gemini acepta un subconjunto de JSON Schema: se quitan $schema, additionalProperties, etc. */
export function geminiSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(geminiSchema);
  if (!schema || typeof schema !== "object") return schema;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema as Record<string, unknown>)) {
    if (!KEEP.has(key)) continue;
    if (key === "properties" && value && typeof value === "object") {
      out.properties = Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([name, sub]) => [name, geminiSchema(sub)]));
    } else if (key === "type" && Array.isArray(value)) {
      const types = value.filter((t) => t !== "null");
      out.type = types[0] ?? "string";
      if (value.includes("null")) out.nullable = true;
    } else out[key] = key === "items" || key === "anyOf" ? geminiSchema(value) : value;
  }
  return out;
}

const part = (item: ContentPart) =>
  item.type === "text" ? { text: item.text } : item.data
    ? { inlineData: { mimeType: item.mediaType, data: item.data } }
    : { fileData: { mimeType: item.mediaType, fileUri: item.url } };

function body(conn: Connection, request: ChatRequest): Record<string, unknown> {
  const contents: Array<{ role: "user" | "model"; parts: unknown[] }> = [];
  const push = (role: "user" | "model", value: unknown) => {
    const last = contents.at(-1);
    if (last && last.role === role) last.parts.push(value);
    else contents.push({ role, parts: [value] });
  };
  for (const message of request.messages) {
    if (message.role === "system") continue;
    if (message.role === "tool") {
      let response: unknown;
      try {
        response = JSON.parse(message.content);
      } catch {
        response = { content: message.content };
      }
      push("user", { functionResponse: { name: encodeToolName(message.name), response: response && typeof response === "object" && !Array.isArray(response) ? response : { content: response } } });
    } else if (message.role === "assistant") {
      if (message.content) push("model", { text: message.content });
      for (const call of message.toolCalls ?? []) {
        push("model", { functionCall: { name: encodeToolName(call.name), args: call.args }, ...(call.meta?.thoughtSignature ? { thoughtSignature: call.meta.thoughtSignature } : {}) });
      }
    } else if (typeof message.content === "string") push("user", { text: message.content });
    else for (const item of message.content) push("user", part(item));
  }
  const system = [request.system, ...request.messages.filter((m) => m.role === "system").map((m) => m.content as string)].filter(Boolean).join("\n\n");
  const generationConfig: Record<string, unknown> = {
    ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
    ...(request.maxTokens ? { maxOutputTokens: request.maxTokens } : {})
  };
  if (request.responseFormat) {
    generationConfig.responseMimeType = "application/json";
    if (request.responseFormat.type === "json_schema") generationConfig.responseSchema = geminiSchema(request.responseFormat.schema);
  }
  return {
    contents,
    ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
    ...(request.tools?.length
      ? { tools: [{ functionDeclarations: request.tools.map((tool) => ({ name: encodeToolName(tool.name), description: tool.description, parameters: geminiSchema(tool.parameters) })) }] }
      : {}),
    ...(request.toolChoice && request.tools?.length
      ? {
        toolConfig: {
          functionCallingConfig: typeof request.toolChoice === "string"
            ? { mode: request.toolChoice === "required" ? "ANY" : request.toolChoice === "none" ? "NONE" : "AUTO" }
            : { mode: "ANY", allowedFunctionNames: [encodeToolName(request.toolChoice.name)] }
        }
      }
      : {}),
    ...(Object.keys(generationConfig).length ? { generationConfig } : {}),
    ...((conn.options.extraBody as Record<string, unknown>) ?? {}),
    ...(request.extra ?? {})
  };
}

const usageOf = (raw: any): Usage => ({
  inputTokens: Number(raw?.promptTokenCount ?? 0),
  outputTokens: Number(raw?.candidatesTokenCount ?? 0) + Number(raw?.thoughtsTokenCount ?? 0),
  ...(raw?.thoughtsTokenCount ? { reasoningTokens: Number(raw.thoughtsTokenCount) } : {}),
  ...(raw?.cachedContentTokenCount ? { cachedInputTokens: Number(raw.cachedContentTokenCount) } : {})
});

const BLOCKED = new Set(["SAFETY", "RECITATION", "BLOCKLIST", "PROHIBITED_CONTENT", "SPII", "IMAGE_SAFETY"]);

function checkBlocked(data: any, conn: Connection) {
  const reason = data?.promptFeedback?.blockReason;
  if (reason) throw new LlmError("content_filter", String(reason), { provider: conn.kind });
}

interface Accumulator {
  text: string;
  reasoning: string;
  calls: ToolCall[];
  reason: string | null;
  usage: Usage;
  model: string;
}

function absorb(acc: Accumulator, data: any, onEvent?: (event: StreamEvent) => void) {
  const candidate = data?.candidates?.[0];
  for (const p of candidate?.content?.parts ?? []) {
    if (p.functionCall) {
      const call: ToolCall = {
        id: `call_${acc.calls.length}`, name: decodeToolName(String(p.functionCall.name)), args: p.functionCall.args ?? {},
        ...(p.thoughtSignature ? { meta: { thoughtSignature: p.thoughtSignature } } : {})
      };
      acc.calls.push(call);
    } else if (typeof p.text === "string") {
      if (p.thought) {
        acc.reasoning += p.text;
        onEvent?.({ type: "reasoning", delta: p.text });
      } else {
        acc.text += p.text;
        onEvent?.({ type: "text", delta: p.text });
      }
    }
  }
  if (candidate?.finishReason) acc.reason = String(candidate.finishReason);
  if (data?.usageMetadata) acc.usage = usageOf(data.usageMetadata);
  if (data?.modelVersion) acc.model = String(data.modelVersion);
}

function result(acc: Accumulator, conn: Connection): ChatResponse {
  if (acc.reason && BLOCKED.has(acc.reason) && !acc.text && !acc.calls.length) throw new LlmError("content_filter", acc.reason, { provider: conn.kind });
  const finishReason: FinishReason = acc.calls.length ? "tool_calls" : acc.reason === "MAX_TOKENS" ? "length"
    : acc.reason && BLOCKED.has(acc.reason) ? "content_filter" : "stop";
  return { text: acc.text, toolCalls: acc.calls, ...(acc.reasoning ? { reasoning: acc.reasoning } : {}), usage: acc.usage, finishReason, model: acc.model };
}

async function* stream(conn: Connection, request: ChatRequest): AsyncGenerator<StreamEvent> {
  const response = await requestStream(conn, {
    url: `${endpoint(conn, request.model, "streamGenerateContent")}?alt=sse`, headers: await authHeaders(conn), body: body(conn, request), timeoutMs: request.timeoutMs
  });
  const acc: Accumulator = { text: "", reasoning: "", calls: [], reason: null, usage: emptyUsage(), model: request.model };
  for await (const message of readSse(response, conn.kind)) {
    let data: any;
    try {
      data = JSON.parse(message.data);
    } catch {
      continue;
    }
    checkBlocked(data, conn);
    const events: StreamEvent[] = [];
    absorb(acc, data, (event) => events.push(event));
    yield* events;
  }
  const final = result(acc, conn);
  for (const call of final.toolCalls) yield { type: "tool_call", call };
  yield { type: "done", response: final };
}

export const geminiAdapter: Adapter = {
  protocol: "gemini",
  async chat(conn, request) {
    const data = await requestJson(conn, { url: endpoint(conn, request.model, "generateContent"), headers: await authHeaders(conn), body: body(conn, request), timeoutMs: request.timeoutMs });
    checkBlocked(data, conn);
    const acc: Accumulator = { text: "", reasoning: "", calls: [], reason: null, usage: emptyUsage(), model: request.model };
    absorb(acc, data);
    return result(acc, conn);
  },
  stream,
  async embed(conn, request) {
    const model = request.model.startsWith("models/") ? request.model : `models/${request.model}`;
    if (conn.protocol === "vertex") {
      const data = await requestJson(conn, {
        url: endpoint(conn, request.model, "predict"), headers: await authHeaders(conn),
        body: { instances: request.input.map((content) => ({ content })) }, timeoutMs: request.timeoutMs
      });
      return { vectors: (data?.predictions ?? []).map((p: any) => p.embeddings?.values ?? []), usage: emptyUsage(), model: request.model };
    }
    const data = await requestJson(conn, {
      url: endpoint(conn, request.model, "batchEmbedContents"), headers: await authHeaders(conn),
      body: { requests: request.input.map((text) => ({ model, content: { parts: [{ text }] } })) }, timeoutMs: request.timeoutMs
    });
    return { vectors: (data?.embeddings ?? []).map((e: any) => e.values ?? []), usage: emptyUsage(), model: request.model };
  },
  async listModels(conn) {
    if (conn.protocol === "vertex") return [];
    const data = await requestJson(conn, { url: `${trimSlash(conn.baseUrl)}/v1beta/models?pageSize=1000`, headers: await authHeaders(conn), timeoutMs: Math.min(conn.timeoutMs, 15_000) });
    return (data?.models ?? []).map((row: any) => ({
      id: String(row.name ?? "").replace(/^models\//, ""),
      ...(row.displayName ? { name: String(row.displayName) } : {}),
      ...(row.inputTokenLimit ? { contextWindow: Number(row.inputTokenLimit) } : {}),
      capabilities: { embeddings: (row.supportedGenerationMethods ?? []).includes("embedContent") }
    }));
  }
};

export const vertexAdapter: Adapter = { ...geminiAdapter, protocol: "vertex" };
