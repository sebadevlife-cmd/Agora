import { z } from "zod";
import type { Runtime } from "../jobs/runtime.ts";
import { connectionFromRow, listProviderRows } from "../llm/connections.ts";
import { budgetState, recordUsage } from "../llm/usage.ts";

export const SNAP_MODEL = "subq-snap-1.2";
export const snapChoices = {
  responder: "Conversar o responder con el contexto disponible.",
  aclarar: "Falta identificar el flujo, falta una capacidad o el pedido es ambiguo.",
  inventario: "Consultar qué aplicaciones o integraciones están configuradas o verificadas.",
  ejecuciones: "Consultar las últimas ejecuciones del flujo n8n vinculado a la sala."
};
type Choice = keyof typeof snapChoices;
export interface SnapDecision {
  choice: Choice | null;
  confidence?: number;
  error?: string;
  tokens?: number;
  latencyMs: number;
}

export async function decide(key: string, instruction: string, choices: Choice[]): Promise<SnapDecision> {
  const start = Date.now();
  try {
    const response = await fetch("https://api.subq.ai/v1/systemone", {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(6000),
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: SNAP_MODEL, state: instruction, store: false,
        questions: { paso: { type: "choice", instructions: "Elegí el próximo paso autorizado para el pedido del usuario.",
          criteria: Object.fromEntries(choices.map(id => [id, snapChoices[id]])) } }
      })
    });
    if (!response.ok) return { choice: null, error: `http_${response.status}`, latencyMs: Date.now() - start };
    const parsed = z.object({
      answers: z.object({ paso: z.object({ type: z.literal("choice"), choice: z.enum(["responder","aclarar","inventario","ejecuciones"]), confidence: z.number().min(0).max(1) }) }),
      usage: z.object({ input_tokens: z.number().int().nonnegative() })
    }).parse(await response.json());
    const { choice, confidence } = parsed.answers.paso;
    if (!choices.includes(choice)) throw new Error("choice");
    return { choice, confidence, tokens: parsed.usage.input_tokens, latencyMs: Date.now() - start };
  } catch {
    return { choice: null, error: "decision_no_disponible", latencyMs: Date.now() - start };
  }
}

export async function observe(runtime: Runtime, scope: { orgId: string; roomId: string; agentId: string; jobId: string },
  instruction: string, inventory: boolean, executions: boolean): Promise<SnapDecision> {
  if ((await budgetState(runtime.db, scope)).hard) return { choice: null, error: "presupuesto", latencyMs: 0 };
  const row = (await listProviderRows(runtime.db, scope.orgId)).find(row => row.kind === "subq" && row.enabled);
  const conn = row && await connectionFromRow(runtime, row);
  if (!conn?.apiKey || conn.baseUrl !== "https://api.subq.ai/v1") return { choice: null, error: "conexion", latencyMs: 0 };
  const choices: Choice[] = ["responder", "aclarar"];
  if (inventory) choices.push("inventario");
  if (executions) choices.push("ejecuciones");
  const decision = await decide(conn.apiKey, instruction, choices);
  const tokens = decision.tokens ?? 0;
  await recordUsage(runtime.db, {
    ...scope, model: SNAP_MODEL, providerId: conn.id, providerName: conn.name, providerKind: "subq",
    locality: "cloud", taskType: "routing", status: decision.error ? "error" : "ok", errorKind: decision.error,
    inputTokens: tokens, outputTokens: 0, costUsd: tokens * 0.04 / 1_000_000, latencyMs: decision.latencyMs,
    fallbackIndex: 0, pseudonymized: true
  });
  return decision;
}
