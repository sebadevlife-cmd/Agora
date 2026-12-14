import { AppError } from "../../../lib/errors.ts";
import { lambdaEventSchema, type LambdaEvent } from "../schema.ts";
import type { AwsAllowlist, AwsConnectionRow, AwsScope, AwsSession } from "../types.ts";
import { invokeScore } from "./sagemaker.ts";
import { putRecord } from "./dynamodb.ts";

// Función Lambda del flujo: valida el esquema del evento, normaliza la devolución,
// pide el puntaje a SageMaker Runtime y guarda el resultado en DynamoDB.
// La invoca API Gateway: Ágora no tiene permiso de invocación directa.

export interface NormalizedReturn {
  status: "scored" | "unscored";
  normalized: { text: string; wordCount: number; references: string[] };
  score: number | null;
  label: string | null;
  record: { pk: string; created: boolean; item: Record<string, unknown> | null };
  warnings: string[];
}

export function validateEvent(raw: unknown): LambdaEvent {
  const parsed = lambdaEventSchema.safeParse(raw);
  if (!parsed.success) {
    throw new AppError(400, "aws_lambda_invalid_event", "La función rechazó el evento: no cumple el esquema.");
  }
  return parsed.data;
}

export async function normalizeReturn(
  scope: AwsScope,
  connection: AwsConnectionRow,
  allowlist: AwsAllowlist,
  session: AwsSession,
  rawEvent: unknown
): Promise<NormalizedReturn> {
  const event = validateEvent(rawEvent);
  const warnings: string[] = [];
  let score: number | null = null;
  let label: string | null = null;

  const endpoint = allowlist.sagemakerEndpoints[0];
  if (endpoint) {
    try {
      const result = await invokeScore(scope, connection, allowlist, session, endpoint, event.draft.text);
      score = result.score;
      label = result.label;
    } catch (error) {
      // Error parcial: la devolución se normaliza y se guarda sin puntaje.
      if (!(error instanceof AppError)) throw error;
      warnings.push(`SageMaker no respondió (${error.code}).`);
    }
  } else {
    warnings.push("La conexión no tiene un endpoint de SageMaker autorizado.");
  }

  const text = event.draft.text.trim();
  const normalized = {
    text,
    wordCount: text.split(/\s+/).filter(Boolean).length,
    references: event.draft.references.map((reference) => reference.ref)
  };
  const status = score === null ? "unscored" : "scored";
  const record = await putRecord(scope, connection, allowlist, session, {
    runId: event.runId,
    correlationId: event.correlationId,
    scenarioId: event.scenarioId,
    status,
    score,
    references: normalized.references.length
  });
  return { status, normalized, score, label, record, warnings };
}
