import type { Adapter, ChatRequest, Connection, Protocol, StreamEvent } from "../types.ts";
import { anthropicAdapter } from "./anthropic.ts";
import { bedrockAdapter } from "./bedrock.ts";
import { cohereAdapter } from "./cohere.ts";
import { geminiAdapter, vertexAdapter } from "./gemini.ts";
import { openAiAdapter } from "./openai.ts";

const adapters: Record<Protocol, Adapter> = {
  openai: openAiAdapter,
  anthropic: anthropicAdapter,
  gemini: geminiAdapter,
  vertex: vertexAdapter,
  bedrock: bedrockAdapter,
  cohere: cohereAdapter
};

export const adapterFor = (protocol: Protocol): Adapter => adapters[protocol];

/** Streaming unificado: si el adaptador no transmite, emite la respuesta completa de una vez. */
export async function* streamChat(conn: Connection, request: ChatRequest): AsyncGenerator<StreamEvent> {
  const adapter = adapterFor(conn.protocol);
  if (adapter.stream) {
    yield* adapter.stream(conn, request);
    return;
  }
  const response = await adapter.chat(conn, request);
  if (response.reasoning) yield { type: "reasoning", delta: response.reasoning };
  if (response.text) yield { type: "text", delta: response.text };
  for (const call of response.toolCalls) yield { type: "tool_call", call };
  yield { type: "done", response };
}
