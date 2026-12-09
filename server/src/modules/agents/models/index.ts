import type { RuntimeEnv } from "../../jobs/env.ts";
import { bridgeProvider, resolveEnvModel } from "../../llm/bridge.ts";
import { rulesProvider } from "./rules.ts";
import type { ModelProvider } from "./types.ts";

const providers = new Map<string, ModelProvider>();

/**
 * Registra un proveedor de modelos en proceso (p. ej. uno interno de la empresa). Los
 * proveedores HTTP (OpenAI, Anthropic, Gemini, locales...) viven en src/modules/llm.
 */
export function registerModelProvider(provider: ModelProvider): void {
  providers.set(provider.id, provider);
}

registerModelProvider(rulesProvider);

export const getModelProvider = (id: string): ModelProvider | undefined => providers.get(id);

export interface ResolvedModel {
  provider: ModelProvider;
  model: string;
  /** Pedido original cuando hubo que caer al proveedor local. */
  fallbackFrom: string | null;
}

/**
 * Resolución sincrónica sin ruteo por organización (resúmenes de reuniones, etc.):
 * "rules" | "<proveedor en proceso>[:modelo]" | "<tipo>[:modelo]" con credenciales de entorno.
 * Si no hay forma de llamarlo, cae a "rules". Los agentes usan el gateway de src/modules/llm.
 */
export function resolveModel(spec: string | null | undefined, env: RuntimeEnv): ResolvedModel {
  const requested = (spec || env.defaultModel || "rules").trim();
  const [providerId, ...rest] = requested.split(":");
  const provider = providers.get(providerId!);
  if (provider?.available(env)) {
    return { provider, model: rest.join(":") || provider.defaultModel(env), fallbackFrom: null };
  }
  const http = resolveEnvModel(requested, env);
  if (http) return { provider: bridgeProvider(http.conn), model: http.model, fallbackFrom: null };
  return { provider: rulesProvider, model: "rules", fallbackFrom: requested === "rules" ? null : requested };
}

export { rulesProvider };
export type { ModelProvider } from "./types.ts";
