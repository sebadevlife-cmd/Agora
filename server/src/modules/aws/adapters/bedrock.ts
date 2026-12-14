import { Pseudonymizer } from "../../agents/pii.ts";
import { AppError } from "../../../lib/errors.ts";
import { recordUsage } from "../../llm/usage.ts";
import { withAwsCall } from "../audit.ts";
import { awsCall } from "../transport.ts";
import type { AwsAllowlist, AwsConnectionRow, AwsScope, AwsSession } from "../types.ts";
import type { RubricReference } from "./opensearch.ts";
import type { ScenarioPayload } from "./s3.ts";

// Bedrock: Converse, igual que el gateway de modelos, pero con las credenciales
// temporales del rol asumido y por el transporte auditado. Un solo modelo autorizado
// y sin cascada: si no es ese modelo, el paso falla (no hay fallback silencioso).
// Sólo texto y salida estructurada simple; no usa tools ni streaming.

const SYSTEM_PROMPT = [
  "Sos un docente clínico que escribe devoluciones sobre simulaciones.",
  "Usás sólo el escenario y las referencias de la rúbrica que te pasan.",
  "Escribís en castellano rioplatense, en tres oraciones cortas: qué se hizo bien, qué falta y un próximo paso concreto.",
  "No inventás datos, diagnósticos ni nombres. Todo el material es sintético."
].join(" ");

const buildPrompt = (scenario: ScenarioPayload, references: RubricReference[]): string => {
  const refs = references.length
    ? references.map((reference) => `- ${reference.title}: ${reference.excerpt}`).join("\n")
    : "- Sin referencias devueltas por el índice autorizado.";
  return [
    `Escenario: ${scenario.title}. ${scenario.summary}`,
    `Hechos observados:\n${scenario.facts.map((fact) => `- ${fact}`).join("\n")}`,
    `Fragmentos de la rúbrica:\n${refs}`,
    "Escribí la devolución para el estudiante."
  ].join("\n\n");
};

interface ConverseBody {
  output?: { message?: { content?: Array<{ text?: string }> } };
  stopReason?: string;
  usage?: { inputTokens?: number; outputTokens?: number };
}

const detailOf = (body: string): string => body.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 180);

export interface DraftResult {
  text: string;
  model: string;
  provider: "bedrock";
  pseudonymized: boolean;
  latencyMs: number;
}

export async function draftReturn(
  scope: AwsScope,
  connection: AwsConnectionRow,
  allowlist: AwsAllowlist,
  session: AwsSession,
  input: { scenario: ScenarioPayload; references: RubricReference[] }
): Promise<DraftResult> {
  const modelId = allowlist.bedrock?.modelId;
  if (!modelId) throw new AppError(403, "aws_model_not_allowed", "La conexión no tiene un modelo de Bedrock autorizado.");

  const body = JSON.stringify({
    messages: [{ role: "user", content: [{ text: buildPrompt(input.scenario, input.references) }] }],
    system: [{ text: SYSTEM_PROMPT }],
    inferenceConfig: { temperature: 0.3, maxTokens: 600 }
  });

  return withAwsCall(scope, { service: "bedrock", operation: "bedrock.Converse", resource: modelId }, async () => {
    const started = Date.now();
    const pii = new Pseudonymizer();
    const response = await awsCall({
      service: "bedrock",
      region: connection.region,
      method: "POST",
      host: `bedrock-runtime.${connection.region}.amazonaws.com`,
      path: `/model/${encodeURIComponent(modelId)}/converse`,
      headers: { "content-type": "application/json", accept: "application/json" },
      body,
      credentials: session.credentials,
      operation: "bedrock.Converse",
      timeoutMs: scope.env.modelTimeoutMs
    });
    const latencyMs = Date.now() - started;
    if (response.status === 429) {
      // La cuota se recupera: la cola reintenta el paso.
      throw new AppError(502, "aws_bedrock_throttled", "Bedrock pidió bajar el ritmo. Se reintenta.");
    }
    if (response.status !== 200) {
      throw new AppError(409, "aws_bedrock_failed",
        `Bedrock no pudo redactar la devolución (HTTP ${response.status}): ${detailOf(response.body)}`);
    }
    let parsed: ConverseBody;
    try {
      parsed = JSON.parse(response.body) as ConverseBody;
    } catch {
      throw new AppError(409, "aws_bedrock_failed", "Bedrock devolvió una respuesta ilegible.");
    }
    const raw = (parsed.output?.message?.content ?? []).map((block) => block.text ?? "").join("").trim();
    if (!raw) throw new AppError(409, "aws_bedrock_empty", "Bedrock devolvió una respuesta vacía.");
    const text = pii.restore(raw).trim();
    await recordUsage(scope.db, {
      orgId: scope.orgId, roomId: scope.roomId, agentId: null, jobId: null,
      providerId: `aws:${connection.id}`, providerKind: "bedrock", providerName: connection.name, locality: "cloud",
      model: modelId, status: "ok",
      inputTokens: Number(parsed.usage?.inputTokens ?? 0), outputTokens: Number(parsed.usage?.outputTokens ?? 0),
      latencyMs, costUsd: 0, fallbackIndex: 0, pseudonymized: true
    });
    return { text, model: modelId, provider: "bedrock" as const, pseudonymized: true, latencyMs };
  });
}
