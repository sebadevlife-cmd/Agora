/** Interfaz unificada de modelos: chat, streaming, tools, salida estructurada, visión y embeddings. */

export type Locality = "cloud" | "local" | "self_hosted";
export type Protocol = "openai" | "anthropic" | "gemini" | "vertex" | "bedrock" | "cohere";

export type ContentPart =
  | { type: "text"; text: string }
  /** Imagen en base64 (data) o por URL (no todos los proveedores aceptan URL remotas). */
  | { type: "image"; mediaType: string; data?: string; url?: string };

export type MessageContent = string | ContentPart[];

export interface ToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
  /** Datos del proveedor que hay que devolver tal cual (p. ej. thoughtSignature de Gemini). Nunca se seudonimizan. */
  meta?: Record<string, unknown>;
}

export type ChatMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: MessageContent }
  /** reasoning: cadena de pensamiento del modelo; algunos proveedores (DeepSeek) exigen reenviarla con tools. */
  | { role: "assistant"; content: string; toolCalls?: ToolCall[]; reasoning?: string }
  | { role: "tool"; toolCallId: string; name: string; content: string };

export interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export type ResponseFormat =
  | { type: "json" }
  | { type: "json_schema"; name: string; schema: Record<string, unknown>; strict?: boolean };

export interface ChatRequest {
  model: string;
  system?: string;
  messages: ChatMessage[];
  tools?: ToolSpec[];
  toolChoice?: "auto" | "none" | "required" | { name: string };
  temperature?: number;
  maxTokens?: number;
  responseFormat?: ResponseFormat;
  reasoningEffort?: string;
  timeoutMs?: number;
  /** Parámetros propios del proveedor que se agregan al cuerpo (p. ej. { thinking: { type: "disabled" } }). */
  extra?: Record<string, unknown>;
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  reasoningTokens?: number;
  cachedInputTokens?: number;
}

export type FinishReason = "stop" | "tool_calls" | "length" | "content_filter" | "other";

export interface ChatResponse {
  text: string;
  toolCalls: ToolCall[];
  /** Fuera de la respuesta visible: se guarda en la traza del trabajo. */
  reasoning?: string;
  usage: Usage;
  finishReason: FinishReason;
  model: string;
  warning?: string;
}

export type StreamEvent =
  | { type: "text"; delta: string }
  | { type: "reasoning"; delta: string }
  | { type: "tool_call"; call: ToolCall }
  | { type: "done"; response: ChatResponse };

export interface EmbedRequest {
  model: string;
  input: string[];
  timeoutMs?: number;
}

export interface EmbedResponse {
  vectors: number[][];
  usage: Usage;
  model: string;
}

export interface Capabilities {
  tools: boolean;
  vision: boolean;
  json: boolean;
  embeddings: boolean;
  streaming: boolean;
  reasoning: boolean;
}

export interface DiscoveredModel {
  id: string;
  name?: string;
  contextWindow?: number;
  ownedBy?: string;
  capabilities?: Partial<Capabilities>;
}

/** Conexión ya resuelta (con la credencial en memoria): nunca se serializa hacia la API. */
export interface Connection {
  id: string;
  orgId: string | null;
  kind: string;
  name: string;
  protocol: Protocol;
  baseUrl: string;
  locality: Locality;
  apiKey: string | undefined;
  options: Record<string, unknown>;
  defaults: { model?: string; temperature?: number; maxTokens?: number; embeddingModel?: string };
  source: "db" | "env";
  enabled: boolean;
  timeoutMs: number;
}

export interface Adapter {
  protocol: Protocol;
  chat(conn: Connection, request: ChatRequest): Promise<ChatResponse>;
  stream?(conn: Connection, request: ChatRequest): AsyncIterable<StreamEvent>;
  embed?(conn: Connection, request: EmbedRequest): Promise<EmbedResponse>;
  listModels?(conn: Connection): Promise<DiscoveredModel[]>;
}

/** Los nombres con punto no son válidos para function calling: artifact.read -> artifact__read. */
export const encodeToolName = (name: string) => name.replace(/\./g, "__");
export const decodeToolName = (name: string) => name.replace(/__/g, ".");

export const textOf = (content: MessageContent): string =>
  typeof content === "string" ? content : content.filter((part) => part.type === "text").map((part) => (part as { text: string }).text).join("\n");

export const hasImages = (messages: readonly ChatMessage[]) =>
  messages.some((message) => message.role === "user" && typeof message.content !== "string" && message.content.some((part) => part.type === "image"));

export const emptyUsage = (): Usage => ({ inputTokens: 0, outputTokens: 0 });

export function parseArgs(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw as Record<string, unknown>;
  try {
    const parsed = JSON.parse(String(raw ?? "") || "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}
