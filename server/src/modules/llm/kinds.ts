import type { Locality, Protocol } from "./types.ts";

/** Ajustes del adaptador OpenAI-compatible para cada proveedor. */
export interface OpenAiQuirks {
  auth?: "bearer" | "api-key" | "optional";
  chatPath?: string;
  modelsPath?: string | null;
  embeddingsPath?: string | null;
  /** Azure: /openai/deployments/<modelo>/... ?api-version= */
  azure?: boolean;
  maxTokensField?: "max_tokens" | "max_completion_tokens";
  /** Modelos que no aceptan temperature (razonadores). */
  noTemperature?: RegExp;
  temperatureRange?: [number, number];
  /** Parámetros que el proveedor no admite y se quitan del cuerpo. */
  stripParams?: string[];
  /** Reenviar reasoning_content en los turnos del asistente (DeepSeek lo exige con tools). */
  echoReasoning?: boolean;
  /** response_format json_schema; si no, json_object + instrucción en el system. */
  jsonSchema?: boolean;
  streamUsage?: boolean;
  /** true: todo el chat va a /v1/responses. false: nunca. undefined: sólo Codex y GPT-6 Luna. */
  responses?: boolean;
}

export interface ProviderKind {
  kind: string;
  displayName: string;
  protocol: Protocol;
  /** Protocolos alternativos por conexión (options.protocol), con su URL base por defecto. */
  altProtocols?: Partial<Record<Protocol, string>>;
  locality: Locality;
  defaultBaseUrl: string;
  /** URL base por región (options.region). */
  regions?: Record<string, string>;
  /** Si la conexión necesita credencial para funcionar. */
  requiresKey: boolean;
  /** Prefijo de variables de entorno para el arranque: <P>_API_KEY, <P>_BASE_URL, <P>_MODEL. */
  envPrefix?: string;
  defaultModel?: string;
  defaultEmbeddingModel?: string;
  /** Puerto local por defecto para la detección. */
  localPort?: number;
  docsUrl: string;
  openai?: OpenAiQuirks;
  notes?: string;
  /** Fecha en que se verificó URL/modelos contra la documentación oficial, o null si no se verificó. */
  verified: string | null;
}

const REASONERS = /^(o\d|gpt-5|gpt-6)/;
const VERIFIED = "2026-11-28";

const kinds: ProviderKind[] = [
  { kind: "subq", displayName: "SubQ Savant", protocol: "openai", locality: "cloud",
    defaultBaseUrl: "https://api.subq.ai/v1", requiresKey: true, envPrefix: "SUBQ",
    defaultModel: "subq-savant-1.4", docsUrl: "https://docs.subq.ai/endpoints/chat-completions-api/",
    openai: { responses: false, jsonSchema: true, embeddingsPath: null }, verified: "2026-12-03" },
  // --- Nube: nativos -----------------------------------------------------------
  {
    kind: "anthropic", displayName: "Anthropic", protocol: "anthropic", locality: "cloud",
    defaultBaseUrl: "https://api.anthropic.com", requiresKey: true, envPrefix: "ANTHROPIC",
    defaultModel: "claude-sonnet-5-5", docsUrl: "https://platform.claude.com/docs/en/models/overview", verified: VERIFIED
  },
  {
    kind: "gemini", displayName: "Google Gemini (AI Studio)", protocol: "gemini", locality: "cloud",
    defaultBaseUrl: "https://generativelanguage.googleapis.com", requiresKey: true, envPrefix: "GEMINI",
    defaultModel: "gemini-flash-latest", defaultEmbeddingModel: "gemini-embedding-2",
    docsUrl: "https://aistudio.google.com/docs/models", verified: VERIFIED
  },
  {
    kind: "vertex", displayName: "Google Vertex AI", protocol: "vertex", locality: "cloud",
    defaultBaseUrl: "https://{location}-aiplatform.googleapis.com", requiresKey: true, envPrefix: "VERTEX",
    defaultModel: "gemini-4-hydrogen", defaultEmbeddingModel: "gemini-embedding-2",
    docsUrl: "https://cloud.google.com/vertex-ai/generative-ai/docs",
    notes: "options: { project, location }. Credencial: JSON de cuenta de servicio (se canjea por un token) o un access token.",
    verified: null
  },
  {
    kind: "bedrock", displayName: "Amazon Bedrock", protocol: "bedrock", locality: "cloud",
    defaultBaseUrl: "https://bedrock-runtime.{region}.amazonaws.com", requiresKey: true, envPrefix: "BEDROCK",
    defaultModel: "amazon.nova-pro-v1:0", defaultEmbeddingModel: "amazon.titan-embed-text-v2:0",
    docsUrl: "https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_Converse.html",
    notes: "options: { region }. Credencial: JSON { accessKeyId, secretAccessKey, sessionToken? }, \"AKID:SECRET\" o una API key de Bedrock (Bearer).",
    verified: null
  },
  {
    kind: "cohere", displayName: "Cohere", protocol: "cohere", locality: "cloud",
    defaultBaseUrl: "https://api.cohere.com", requiresKey: true, envPrefix: "COHERE",
    defaultModel: "command-a-03-2025", defaultEmbeddingModel: "embed-v4.0", docsUrl: "https://docs.cohere.com/reference/chat", verified: null
  },
  // --- Nube: OpenAI-compatibles ----------------------------------------------------
  {
    kind: "openai", displayName: "OpenAI", protocol: "openai", locality: "cloud",
    defaultBaseUrl: "https://api.openai.com/v1", requiresKey: true, envPrefix: "OPENAI",
    defaultModel: "gpt-6.2-sol", defaultEmbeddingModel: "text-embedding-3-small",
    docsUrl: "https://developers.openai.com/api/docs/pricing",
    openai: { maxTokensField: "max_completion_tokens", noTemperature: REASONERS, jsonSchema: true }, verified: VERIFIED
  },
  {
    kind: "azure_openai", displayName: "Azure OpenAI", protocol: "openai", locality: "cloud",
    defaultBaseUrl: "https://{resource}.openai.azure.com", requiresKey: true, envPrefix: "AZURE_OPENAI",
    docsUrl: "https://learn.microsoft.com/azure/ai-services/openai/reference",
    notes: "El modelo es el nombre del deployment. options.apiVersion (por defecto 2024-10-21; \"v1\" usa /openai/v1).",
    openai: { auth: "api-key", azure: true, maxTokensField: "max_completion_tokens", noTemperature: REASONERS, jsonSchema: true }, verified: null
  },
  {
    kind: "mistral", displayName: "Mistral AI", protocol: "openai", locality: "cloud",
    defaultBaseUrl: "https://api.mistral.ai/v1", requiresKey: true, envPrefix: "MISTRAL",
    defaultModel: "mistral-large-latest", defaultEmbeddingModel: "mistral-embed",
    docsUrl: "https://docs.mistral.ai/api/", openai: { jsonSchema: true }, verified: null
  },
  {
    kind: "deepseek", displayName: "DeepSeek", protocol: "openai", locality: "cloud",
    altProtocols: { anthropic: "https://api.deepseek.com/anthropic" },
    defaultBaseUrl: "https://api.deepseek.com", requiresKey: true, envPrefix: "DEEPSEEK", defaultModel: "deepseek-flash",
    docsUrl: "https://api-docs.deepseek.com/quick_start/pricing/",
    notes: "deepseek-chat y deepseek-reasoner se discontinuaron el 2026-07-24 (usar deepseek-flash / deepseek-v4-pro). El modo thinking viene activo: reasoning_content se guarda en la traza y se reenvía en los turnos con tools (lo exige la API). En thinking, temperature no tiene efecto y tool_choice required/nombrado da 400.",
    openai: { echoReasoning: true, jsonSchema: false, stripParams: ["frequency_penalty", "presence_penalty"] }, verified: VERIFIED
  },
  {
    kind: "xai", displayName: "xAI (Grok)", protocol: "openai", locality: "cloud",
    defaultBaseUrl: "https://api.x.ai/v1", requiresKey: true, envPrefix: "XAI", defaultModel: "grok-4",
    docsUrl: "https://docs.x.ai/docs/api-reference", openai: { jsonSchema: true }, verified: null
  },
  {
    kind: "groq", displayName: "Groq", protocol: "openai", locality: "cloud",
    defaultBaseUrl: "https://api.groq.com/openai/v1", requiresKey: true, envPrefix: "GROQ", defaultModel: "llama-3.3-70b-versatile",
    docsUrl: "https://console.groq.com/docs/openai", openai: { jsonSchema: true }, verified: null
  },
  {
    kind: "together", displayName: "Together AI", protocol: "openai", locality: "cloud",
    defaultBaseUrl: "https://api.together.xyz/v1", requiresKey: true, envPrefix: "TOGETHER",
    defaultModel: "meta-llama/Llama-3.3-70B-Instruct-Turbo", docsUrl: "https://docs.together.ai/docs/openai-api-compatibility",
    openai: { jsonSchema: true }, verified: null
  },
  {
    kind: "fireworks", displayName: "Fireworks AI", protocol: "openai", locality: "cloud",
    defaultBaseUrl: "https://api.fireworks.ai/inference/v1", requiresKey: true, envPrefix: "FIREWORKS",
    defaultModel: "accounts/fireworks/models/llama-v3p3-70b-instruct", docsUrl: "https://docs.fireworks.ai/tools-sdks/openai-compatibility",
    openai: { jsonSchema: true }, verified: null
  },
  {
    kind: "perplexity", displayName: "Perplexity", protocol: "openai", locality: "cloud",
    defaultBaseUrl: "https://api.perplexity.ai", requiresKey: true, envPrefix: "PERPLEXITY", defaultModel: "sonar-pro",
    docsUrl: "https://docs.perplexity.ai/api-reference/chat-completions",
    openai: { modelsPath: null, embeddingsPath: null, jsonSchema: true }, verified: null
  },
  {
    kind: "zai", displayName: "Z.ai (GLM)", protocol: "openai", locality: "cloud",
    altProtocols: { anthropic: "https://api.z.ai/api/anthropic" },
    defaultBaseUrl: "https://api.z.ai/api/paas/v4",
    regions: { global: "https://api.z.ai/api/paas/v4", china: "https://open.bigmodel.cn/api/paas/v4" },
    requiresKey: true, envPrefix: "ZAI", defaultModel: "glm-4.6",
    docsUrl: "https://docs.z.ai/guides/develop/http/introduction",
    notes: "OpenAI-compatible; options.protocol \"anthropic\" usa el endpoint de coding https://api.z.ai/api/anthropic. thinking: { type: \"enabled\" } por extra.",
    openai: { echoReasoning: true, jsonSchema: false }, verified: VERIFIED
  },
  {
    kind: "moonshot", displayName: "Kimi", protocol: "openai", locality: "cloud",
    defaultBaseUrl: "https://api.moonshot.ai/v1",
    regions: { global: "https://api.moonshot.ai/v1", china: "https://api.moonshot.cn/v1" },
    requiresKey: true, envPrefix: "MOONSHOT", defaultModel: "kimi-k3",
    docsUrl: "https://platform.kimi.ai/docs/api/list-models",
    notes: "Moonshot AI. La serie kimi-k2 (k2-0905, k2-turbo, k2-thinking) se retiró en mayo de 2026; K2.6/K2.7 cierran a fin de 2026. Las claves de platform.kimi.ai (global) y platform.kimi.com (China) no son intercambiables.",
    openai: { echoReasoning: true, jsonSchema: false }, verified: VERIFIED
  },
  {
    kind: "qwen", displayName: "Qwen (DashScope)", protocol: "openai", locality: "cloud",
    defaultBaseUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
    regions: { international: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1", china: "https://dashscope.aliyuncs.com/compatible-mode/v1" },
    requiresKey: true, envPrefix: "DASHSCOPE", defaultModel: "qwen-plus", defaultEmbeddingModel: "text-embedding-v3",
    docsUrl: "https://www.alibabacloud.com/help/en/model-studio/compatibility-of-openai-with-dashscope",
    openai: { jsonSchema: false }, verified: null
  },
  {
    kind: "openrouter", displayName: "OpenRouter", protocol: "openai", locality: "cloud",
    defaultBaseUrl: "https://openrouter.ai/api/v1", requiresKey: true, envPrefix: "OPENROUTER", defaultModel: "openrouter/auto",
    docsUrl: "https://openrouter.ai/docs/api-reference/overview", openai: { jsonSchema: true, embeddingsPath: null }, verified: null
  },
  {
    kind: "inception", displayName: "Inception Labs (Mercury)", protocol: "openai", locality: "cloud",
    defaultBaseUrl: "https://api.inceptionlabs.ai/v1", requiresKey: true, envPrefix: "INCEPTION", defaultModel: "mercury-3",
    docsUrl: "https://docs.inceptionlabs.ai/api-reference/chat/create-a-chat-completion",
    notes: "LLM de difusión. temperature sólo entre 0.5 y 1 (se ajusta), max_completion_tokens; no admite top_p, frequency_penalty, presence_penalty, seed ni logprobs. Imágenes sólo como data URL. mercury-coder ya no está disponible. La API cierra el 2026-12-28.",
    openai: {
      maxTokensField: "max_completion_tokens", temperatureRange: [0.5, 1], jsonSchema: true, embeddingsPath: null,
      stripParams: ["top_p", "frequency_penalty", "presence_penalty", "seed", "logprobs", "top_logprobs", "n"]
    },
    verified: VERIFIED
  },
  // --- Locales ---------------------------------------------------------------------
  {
    kind: "ollama", displayName: "Ollama", protocol: "openai", locality: "local",
    defaultBaseUrl: "http://127.0.0.1:11434/v1", requiresKey: false, envPrefix: "OLLAMA", localPort: 11434,
    defaultEmbeddingModel: "nomic-embed-text", docsUrl: "https://github.com/ollama/ollama/blob/main/docs/openai.md",
    openai: { auth: "optional", jsonSchema: true }, verified: null
  },
  {
    kind: "lmstudio", displayName: "LM Studio", protocol: "openai", locality: "local",
    defaultBaseUrl: "http://127.0.0.1:1234/v1", requiresKey: false, envPrefix: "LMSTUDIO", localPort: 1234,
    docsUrl: "https://lmstudio.ai/docs/app/api/endpoints/openai", openai: { auth: "optional", jsonSchema: true }, verified: null
  },
  {
    kind: "vllm", displayName: "vLLM", protocol: "openai", locality: "self_hosted",
    defaultBaseUrl: "http://127.0.0.1:8000/v1", requiresKey: false, envPrefix: "VLLM", localPort: 8000,
    docsUrl: "https://docs.vllm.ai/en/latest/serving/openai_compatible_server.html", openai: { auth: "optional", jsonSchema: true }, verified: null
  },
  {
    kind: "llamacpp", displayName: "llama.cpp server", protocol: "openai", locality: "local",
    defaultBaseUrl: "http://127.0.0.1:8080/v1", requiresKey: false, envPrefix: "LLAMACPP", localPort: 8080,
    docsUrl: "https://github.com/ggml-org/llama.cpp/tree/master/tools/server", openai: { auth: "optional", jsonSchema: true }, verified: null
  },
  {
    kind: "localai", displayName: "LocalAI", protocol: "openai", locality: "local",
    defaultBaseUrl: "http://127.0.0.1:8080/v1", requiresKey: false, envPrefix: "LOCALAI", localPort: 8080,
    docsUrl: "https://localai.io/features/openai-functions/", openai: { auth: "optional", jsonSchema: true, streamUsage: false }, verified: null
  },
  {
    kind: "tgi", displayName: "Hugging Face TGI", protocol: "openai", locality: "self_hosted",
    defaultBaseUrl: "http://127.0.0.1:8080/v1", requiresKey: false, envPrefix: "TGI", localPort: 8080,
    defaultModel: "tgi", docsUrl: "https://huggingface.co/docs/text-generation-inference/messages_api",
    openai: { auth: "optional", jsonSchema: false, streamUsage: false, embeddingsPath: null }, verified: null
  },
  {
    kind: "openai_compatible", displayName: "OpenAI-compatible (URL propia)", protocol: "openai", locality: "self_hosted",
    defaultBaseUrl: "http://127.0.0.1:8000/v1", requiresKey: false, envPrefix: "CUSTOM_LLM",
    docsUrl: "https://platform.openai.com/docs/api-reference/chat", openai: { auth: "optional", jsonSchema: true }, verified: null
  }
];

const byKind = new Map(kinds.map((item) => [item.kind, item]));

export const listKinds = (): ProviderKind[] => [...byKind.values()];
export const getKind = (kind: string): ProviderKind | undefined => byKind.get(kind);

/** Para packs: un proveedor OpenAI-compatible más (p. ej. un gateway interno). */
export function registerProviderKind(definition: ProviderKind): void {
  byKind.set(definition.kind, definition);
}

export function defaultBaseUrl(definition: ProviderKind, options: Record<string, unknown>, protocol: Protocol): string {
  const fill = (url: string) =>
    url
      .replace("{region}", String(options.region ?? "us-east-1"))
      .replace("{location}", String(options.location ?? "us-central1"))
      .replace("{resource}", String(options.resource ?? "recurso"));
  if (protocol !== definition.protocol && definition.altProtocols?.[protocol]) return fill(definition.altProtocols[protocol]!);
  if (definition.regions && typeof options.region === "string" && definition.regions[options.region]) return definition.regions[options.region]!;
  if (definition.kind === "vertex" && options.location === "global") return "https://aiplatform.googleapis.com";
  return fill(definition.defaultBaseUrl);
}
