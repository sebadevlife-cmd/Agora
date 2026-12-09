import type { RuntimeEnv } from "../../jobs/env.ts";

export interface ToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export type ChatMessage =
  | { role: "user"; content: string }
  | { role: "assistant"; content: string; toolCalls?: ToolCall[] }
  | { role: "tool"; toolCallId: string; name: string; content: string };

export interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

/** Datos estructurados para el proveedor local "rules"; los proveedores externos los ignoran. */
export interface RulesHints {
  agentName: string;
  instruction: string;
  attachments: Array<{ name: string }>;
  artifact: {
    id: string;
    type: string;
    title: string;
    content: Record<string, unknown>;
    revisionId: string | null;
    label: string | null;
  } | null;
}

export interface ModelRequest {
  model: string;
  temperature: number;
  system: string;
  messages: ChatMessage[];
  tools: ToolSpec[];
  hints: RulesHints;
}

export interface ModelResponse {
  text: string;
  toolCalls: ToolCall[];
  provider: string;
  model: string;
  usage?: { inputTokens?: number; outputTokens?: number };
}

export interface ModelProvider {
  id: string;
  /** true si los datos salen del proceso: se seudonimiza la PII antes de llamar. */
  external: boolean;
  available(env: RuntimeEnv): boolean;
  defaultModel(env: RuntimeEnv): string;
  generate(request: ModelRequest, env: RuntimeEnv): Promise<ModelResponse>;
}

/** Los nombres con punto no son válidos para function calling: artifact.read -> artifact__read. */
export const encodeToolName = (name: string) => name.replace(/\./g, "__");
export const decodeToolName = (name: string) => name.replace(/__/g, ".");
