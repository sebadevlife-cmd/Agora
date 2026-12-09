import type { RuntimeEnv } from "../jobs/env.ts";
import type { ModelProvider, ModelResponse } from "../agents/models/types.ts";
import { adapterFor } from "./adapters/index.ts";
import { envConnections } from "./connections.ts";
import { getKind } from "./kinds.ts";
import type { Connection } from "./types.ts";

/** Expone una conexión HTTP como proveedor "en proceso" para código que todavía usa ModelProvider. */
export function bridgeProvider(conn: Connection): ModelProvider {
  return {
    id: conn.id,
    external: true,
    available: () => true,
    defaultModel: () => conn.defaults.model ?? getKind(conn.kind)?.defaultModel ?? "",
    async generate(request): Promise<ModelResponse> {
      const reply = await adapterFor(conn.protocol).chat(conn, {
        model: request.model, system: request.system, messages: request.messages, tools: request.tools,
        temperature: request.temperature, timeoutMs: conn.timeoutMs
      });
      return {
        text: reply.text, toolCalls: reply.toolCalls.map(({ meta: _meta, ...call }) => call), provider: conn.id, model: reply.model || request.model,
        usage: { inputTokens: reply.usage.inputTokens, outputTokens: reply.usage.outputTokens }
      };
    }
  };
}

/** "kind", "kind:modelo", "kind/modelo" o "env:kind/modelo" contra las conexiones de entorno. */
export function resolveEnvModel(spec: string, env: RuntimeEnv): { conn: Connection; model: string } | null {
  const conns = envConnections(env);
  let target = spec.startsWith("env:") ? spec.slice(4) : spec;
  let model = "";
  const slash = target.indexOf("/");
  const colon = target.indexOf(":");
  if (slash > 0 && (colon < 0 || slash < colon)) [target, model] = [target.slice(0, slash), target.slice(slash + 1)];
  else if (colon > 0) [target, model] = [target.slice(0, colon), target.slice(colon + 1)];
  const conn = conns.find((item) => item.kind === target);
  if (!conn) return null;
  model ||= conn.defaults.model ?? "";
  return model ? { conn, model } : null;
}
