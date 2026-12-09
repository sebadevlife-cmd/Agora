import type { Capabilities } from "./types.ts";

export interface CatalogModel {
  kind: string;
  id: string;
  name: string;
  type: "chat" | "embedding";
  contextWindow: number | null;
  maxOutput: number | null;
  capabilities: Capabilities;
  /** USD por 1M de tokens; null si no se conoce. */
  pricing: { input: number | null; output: number | null };
  /** Fecha de verificación contra la documentación oficial o la fuente indicada; null si no se verificó. */
  verified: string | null;
  notes?: string;
  deprecated?: boolean;
}

const caps = (flags: Partial<Capabilities> = {}): Capabilities => ({
  tools: true, vision: false, json: true, embeddings: false, streaming: true, reasoning: false, ...flags
});
const EMBED = caps({ tools: false, json: false, embeddings: true, streaming: false });
const V = "2026-11-28";

type Seed = [id: string, name: string, ctx: number | null, input: number | null, output: number | null, flags?: Partial<Capabilities>, extra?: Partial<CatalogModel>];

const seed = (kind: string, verified: string | null, rows: Seed[]): CatalogModel[] =>
  rows.map(([id, name, ctx, input, output, flags, extra]) => ({
    kind, id, name, type: flags?.embeddings ? "embedding" : "chat", contextWindow: ctx, maxOutput: null,
    capabilities: flags?.embeddings ? { ...EMBED, ...flags } : caps(flags), pricing: { input, output }, verified, ...extra
  }));

/** Catálogo base (editable por organización). Precios de lista estándar; sin cache ni batch. */
export const BUILTIN_MODELS: CatalogModel[] = [
  ...seed("subq", "2026-12-03", [
    ["subq-savant-1.4", "SubQ Savant 1.4", 4_000_000, 0.1, 0.5, { vision: true, reasoning: true, tools: true, streaming: false }]
  ]),
  ...seed("openai", V, [
    ["gpt-6.2-sol", "GPT-6.2 Sol", null, 2, 10, { vision: true, reasoning: true }],
    ["gpt-6.2-astra", "GPT-6.2 Astra", null, 8, 40, { vision: true, reasoning: true }],
    ["gpt-6.1-terra", "GPT-6.1 Terra", null, 1, 5, { vision: true, reasoning: true }],
    ["gpt-6-luna", "GPT-6 Luna", null, 0.1, 0.5, { vision: true, reasoning: true }],
    ["gpt-5.4-mini", "GPT-5.4 mini", null, 0.75, 4.5, { vision: true, reasoning: true }],
    ["gpt-4.1-mini", "GPT-4.1 mini", 1_047_576, 0.4, 1.6, { vision: true }],
    ["text-embedding-3-small", "text-embedding-3-small", 8192, 0.02, 0, { embeddings: true }],
    ["text-embedding-3-large", "text-embedding-3-large", 8192, 0.13, 0, { embeddings: true }]
  ]),
  ...seed("anthropic", V, [
    ["claude-fable-5-2", "Claude Fable 5.2", 1_000_000, 8, 40, { vision: true, reasoning: true, json: false }],
    ["claude-opus-5-5", "Claude Opus 5.5", null, 4, 20, { vision: true, reasoning: true, json: false }],
    ["claude-sonnet-5-5", "Claude Sonnet 5.5", null, 2, 10, { vision: true, reasoning: true, json: false }],
    ["claude-haiku-5-5", "Claude Haiku 5.5", 1_000_000, 0.1, 0.5, { vision: true, json: false }, { notes: "Prompts > 100K: $0.50 / $2.50." }]
  ]),
  ...seed("gemini", V, [
    ["gemini-flash-latest", "Gemini Flash (latest)", 1_000_000, null, null, { vision: true, reasoning: true }, { notes: "Alias móvil de AI Studio: siempre el Flash vigente, no una foto fija." }],
    ["gemini-flash-lite-latest", "Gemini Flash-Lite (latest)", null, null, null, { vision: true }],
    ["gemini-4-hydrogen", "Gemini 4 Hydrogen", 1_000_000, 1.5, 7.5, { vision: true, reasoning: true }],
    ["gemini-4-neon", "Gemini 4 Neon", 1_000_000, 3, 15, { vision: true, reasoning: true }],
    ["gemini-4-carbon", "Gemini 4 Carbon", 1_000_000, 2, 10, { vision: true, reasoning: true }, { notes: "Precio introductorio hasta el 2026-11-30; desde el 1-dic: $4 / $20." }],
    ["gemini-3.5-flash-lite", "Gemini 3.5 Flash-Lite", 1_000_000, 0.3, 2.5, { vision: true, reasoning: true }],
    ["gemini-embedding-2", "Gemini Embedding 2", null, null, 0, { embeddings: true }, { verified: null }]
  ]),
  ...seed("vertex", null, [
    ["gemini-4-hydrogen", "Gemini 4 Hydrogen (Vertex)", 1_000_000, 1.5, 7.5, { vision: true, reasoning: true }],
    ["gemini-4-neon", "Gemini 4 Neon (Vertex)", 1_000_000, 3, 15, { vision: true, reasoning: true }]
  ]),
  ...seed("bedrock", null, [
    ["amazon.nova-pro-v1:0", "Amazon Nova Pro", 300_000, 0.8, 3.2, { vision: true }],
    ["amazon.nova-lite-v1:0", "Amazon Nova Lite", 300_000, 0.06, 0.24, { vision: true }],
    ["amazon.titan-embed-text-v2:0", "Titan Text Embeddings v2", 8192, 0.02, 0, { embeddings: true }]
  ]),
  ...seed("cohere", null, [
    ["command-a-03-2025", "Command A", 256_000, 2.5, 10],
    ["command-r7b-12-2024", "Command R7B", 128_000, 0.0375, 0.15],
    ["embed-v4.0", "Embed v4", 128_000, 0.12, 0, { embeddings: true }]
  ]),
  ...seed("mistral", null, [
    ["mistral-large-latest", "Mistral Large", 128_000, 2, 6],
    ["mistral-small-latest", "Mistral Small", 128_000, 0.1, 0.3, { vision: true }],
    ["codestral-latest", "Codestral", 256_000, 0.3, 0.9],
    ["mistral-embed", "Mistral Embed", 8192, 0.1, 0, { embeddings: true }]
  ]),
  ...seed("deepseek", V, [
    ["deepseek-flash", "DeepSeek V4.1 Flash", 1_000_000, 0.3, 1.2, { vision: true, reasoning: true },
      { maxOutput: 384_000, notes: "Precio en horario pico; fuera de pico es la mitad. Entrada con cache: $0.006." }],
    ["deepseek-v4-pro", "DeepSeek V4 Pro", 1_000_000, 1.32, 3.96, { reasoning: true },
      { maxOutput: 384_000, notes: "Precio en horario pico; fuera de pico es la mitad." }],
    ["deepseek-chat", "deepseek-chat (discontinuado)", null, null, null, {}, { deprecated: true, notes: "Discontinuado el 2026-07-24." }],
    ["deepseek-reasoner", "deepseek-reasoner (discontinuado)", null, null, null, { reasoning: true }, { deprecated: true, notes: "Discontinuado el 2026-07-24." }]
  ]),
  ...seed("zai", V, [
    ["glm-5.3", "GLM-5.3", null, 1.4, 4.4, { reasoning: true }],
    ["glm-5.3-flash", "GLM-5.3 Flash", null, 0.15, 0.5, { reasoning: true }],
    ["glm-4.7", "GLM-4.7", null, 0.6, 2.2, { reasoning: true }],
    ["glm-4.6", "GLM-4.6", 200_000, 0.6, 2.2, { reasoning: true }, { maxOutput: 128_000 }],
    ["glm-4.6v", "GLM-4.6V", null, 0.3, 0.9, { vision: true, reasoning: true }],
    ["glm-4.5v", "GLM-4.5V", null, 0.6, 1.8, { vision: true, reasoning: true }, { maxOutput: 16_000 }],
    ["glm-4.6v-flash", "GLM-4.6V Flash", null, 0, 0, { vision: true }]
  ]),
  ...seed("moonshot", null, [
    ["kimi-k3", "Kimi K3", 1_048_576, 3, 15, { reasoning: true }, { notes: "Precio de fuente secundaria (benchlm.ai, 2026-11-23); verificar en platform.kimi.ai." }],
    ["kimi-k3.1-pro", "Kimi K3.1 Pro", 1_048_576, 2, 10, { reasoning: true }, { notes: "Precio de fuente secundaria; verificar." }],
    ["kimi-k2.6", "Kimi K2.6", 262_144, 0.95, 4, {}, { deprecated: true, notes: "Cerrado a cuentas nuevas desde el 2026-10-31; se retira a fin de 2026." }]
  ]),
  ...seed("qwen", null, [
    ["qwen-max", "Qwen Max", 32_768, 1.6, 6.4],
    ["qwen-plus", "Qwen Plus", 131_072, 0.4, 1.2],
    ["qwen-turbo", "Qwen Turbo", 1_000_000, 0.05, 0.2],
    ["qwen-vl-plus", "Qwen VL Plus", 131_072, 0.21, 0.63, { vision: true }],
    ["text-embedding-v3", "Text Embedding v3", 8192, 0.07, 0, { embeddings: true }]
  ]),
  ...seed("xai", null, [["grok-4", "Grok 4", 256_000, 3, 15, { vision: true, reasoning: true }]]),
  ...seed("groq", null, [["llama-3.3-70b-versatile", "Llama 3.3 70B (Groq)", 131_072, 0.59, 0.79]]),
  ...seed("together", null, [["meta-llama/Llama-3.3-70B-Instruct-Turbo", "Llama 3.3 70B Turbo", 131_072, 0.88, 0.88]]),
  ...seed("fireworks", null, [["accounts/fireworks/models/llama-v3p3-70b-instruct", "Llama 3.3 70B (Fireworks)", 131_072, 0.9, 0.9]]),
  ...seed("perplexity", null, [
    ["sonar", "Sonar", 128_000, 1, 1, { tools: false }],
    ["sonar-pro", "Sonar Pro", 200_000, 3, 15, { tools: false }]
  ]),
  ...seed("openrouter", null, [["openrouter/auto", "OpenRouter Auto", null, null, null]]),
  ...seed("inception", V, [
    ["mercury-3", "Mercury 3", 1_000_000, 0.1, 0.35, { reasoning: true }, { maxOutput: 131_072, notes: "50% de descuento de lanzamiento (lista: $0.20 / $0.70). La API cierra el 2026-12-28." }],
    ["mercury-2.5", "Mercury 2.5", 260_000, 0.2, 0.75, { reasoning: true }, { maxOutput: 65_536 }],
    ["mercury-2", "Mercury 2", 128_000, 0.25, 0.75, {}, { maxOutput: 50_000 }],
    ["mercury-coder", "Mercury Coder (retirado)", 128_000, null, null, {}, { deprecated: true, notes: "Sin proveedor desde el 2026-04-16." }]
  ])
];

const LOCAL_KINDS = new Set(["ollama", "lmstudio", "vllm", "llamacpp", "localai", "tgi", "openai_compatible"]);

/** Capacidades supuestas para un modelo que no está en el catálogo (p. ej. uno local descubierto). */
export function guessModel(kind: string, id: string, discovered?: Partial<Capabilities>): CatalogModel {
  const lower = id.toLowerCase();
  const embedding = /embed|bge|e5-|minilm|nomic/.test(lower);
  const vision = /llava|vision|-vl|vl-|qwen2\.5vl|gemma3|minicpm-v|pixtral|llama3\.2-vision/.test(lower);
  return {
    kind, id, name: id, type: embedding ? "embedding" : "chat", contextWindow: null, maxOutput: null,
    capabilities: embedding ? EMBED : caps({ vision, ...discovered }),
    pricing: LOCAL_KINDS.has(kind) ? { input: 0, output: 0 } : { input: null, output: null },
    verified: null
  };
}

export const isLocalKind = (kind: string) => LOCAL_KINDS.has(kind);

export function costUsd(model: Pick<CatalogModel, "pricing"> | undefined, usage: { inputTokens: number; outputTokens: number }): number {
  if (!model) return 0;
  const input = model.pricing.input ?? 0;
  const output = model.pricing.output ?? 0;
  return Math.round(((usage.inputTokens * input + usage.outputTokens * output) / 1_000_000) * 1e6) / 1e6;
}
