import { AppError } from "../../lib/errors.ts";
import { registerJobHandler, type JobContext } from "../jobs/queue.ts";
import { postMessage } from "../messages/service.ts";
import { executeTool, type ToolResult } from "../tools/service.ts";
import { finishRun, normalizeAllowlist, requireConnection, requireRun, saveRunSteps } from "./service.ts";
import { demoObjectKey, DEMO_RUBRIC_QUERY } from "./demo.ts";
import type { AwsService } from "./schema.ts";
import type { AwsRunRow, AwsRunStep } from "./types.ts";

// Flujo de la devolución: una corrida, siete capacidades. Cada paso pasa por
// executeTool, así que hereda membresía, permisos, aprobaciones, idempotencia por
// paso y la auditoría de tool_audit. Las llamadas a AWS quedan además en aws_call_audit.

class AwsStepError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "AwsStepError";
  }
}

interface StepData {
  scenario: { id: string; title: string; summary: string; transcript: Array<{ speaker: string; text: string }>; facts: string[] };
  objectKey: string;
}

interface RubricData { references: Array<{ ref: string; title: string; excerpt: string }> }
interface DraftData { draft: { text: string; model: string; provider: string } }
interface NormalizeData {
  status: "scored" | "unscored";
  normalized: { text: string; wordCount: number; references: string[] };
  score: number | null;
  label: string | null;
  record: { pk: string; created: boolean; item: Record<string, unknown> | null };
  warnings: string[];
}
interface RecordData { record: Record<string, unknown> }

interface FlowState {
  job: JobContext;
  run: AwsRunRow;
  steps: AwsRunStep[];
}

function mergeStep(state: FlowState, step: AwsRunStep): void {
  const index = state.steps.findIndex((item) => item.key === step.key);
  if (index >= 0) state.steps[index] = step;
  else state.steps.push(step);
}

async function runStep<T>(state: FlowState, service: AwsService, toolId: string, args: Record<string, unknown>): Promise<T> {
  const actor = state.job.createdBy;
  if (!actor) throw new AppError(500, "aws_run_without_actor", "La corrida no tiene autor.");
  const key = `aws:${service}`;
  const started = Date.now();
  let result: ToolResult;
  try {
    result = await executeTool(state.job.runtime, {
      toolId,
      args: { connectionId: state.run.connection_id, runId: state.run.id, ...args },
      actor,
      roomId: state.run.room_id,
      job: state.job,
      stepKey: key
    });
  } catch (error) {
    const code = error instanceof AppError ? error.code : "aws_step_failed";
    const message = error instanceof Error ? error.message : "Falló el paso del conector.";
    // Transporte ausente o configuración rota: no se reintenta, la corrida falla visible.
    const permanent = code === "aws_transport_not_configured" || (error instanceof AppError && error.statusCode < 500);
    if (!permanent) throw error;
    mergeStep(state, { key, service, toolId, status: "error", summary: message, errorCode: code, latencyMs: Date.now() - started, at: new Date().toISOString() });
    await saveRunSteps(state.job.db, state.run.id, state.steps, "running");
    throw new AwsStepError(code, message);
  }
  const at = new Date().toISOString();
  if (!result.ok) {
    mergeStep(state, { key, service, toolId, status: "error", summary: result.error.message, errorCode: result.error.code, latencyMs: Date.now() - started, at });
    await saveRunSteps(state.job.db, state.run.id, state.steps, "running");
    throw new AwsStepError(result.error.code, result.error.message);
  }
  mergeStep(state, { key, service, toolId, status: "ok", summary: result.summary, latencyMs: Date.now() - started, at });
  await saveRunSteps(state.job.db, state.run.id, state.steps, "running");
  return result.data as T;
}

function messageText(run: AwsRunRow, draft: DraftData, normalized: NormalizeData, references: number): string {
  const score = normalized.score === null ? "Sin puntaje (SageMaker no disponible)" : `Puntaje ${normalized.score.toFixed(2)} (${normalized.label ?? "sin etiqueta"})`;
  return [
    "Preparé la devolución de la simulación clínica.",
    "",
    draft.draft.text,
    "",
    `${score} · Estado: ${normalized.status} · Referencias: ${references}`,
    `Trazabilidad: corrida ${run.id.slice(0, 8)} · modelo ${draft.draft.model} · ${normalized.record.created ? "registro guardado" : "registro ya existente"}.`
  ].join("\n");
}

registerJobHandler("aws.simulation_return", {
  async run(job) {
    const runId = String(job.job.payload?.runId ?? "");
    const run = await requireRun(job.db, job.job.org_id, runId);
    if (run.status === "succeeded" || run.status === "partial") {
      return { runId: run.id, status: run.status, replayed: true };
    }
    const connection = await requireConnection(job.db, run.org_id, run.connection_id);
    const allowlist = normalizeAllowlist(connection.allowlist);
    const state: FlowState = { job, run, steps: [...(run.steps ?? [])] };

    try {
      if (!job.createdBy) throw new AppError(500, "aws_run_without_actor", "La corrida no tiene autor.");
      await saveRunSteps(job.db, run.id, state.steps, "running");

      await job.progress("Leyendo el escenario autorizado de S3");
      const scenario = await runStep<StepData>(state, "s3", "aws.scenario_read", {});

      await job.progress("Buscando la rúbrica en el índice autorizado");
      const rubric = await runStep<RubricData>(state, "opensearch", "aws.rubric_search", { query: DEMO_RUBRIC_QUERY });

      await job.progress("Redactando la devolución con Bedrock");
      const draft = await runStep<DraftData>(state, "bedrock", "aws.return_draft", {
        scenario: scenario.scenario,
        references: rubric.references
      });

      await job.progress("Normalizando la devolución en API Gateway");
      const normalized = await runStep<NormalizeData>(state, "apigw", "aws.return_normalize", {
        scenarioId: scenario.scenario.id,
        draft: { text: draft.draft.text, references: rubric.references }
      });

      await job.progress("Leyendo el registro de DynamoDB");
      const stored = await runStep<RecordData>(state, "dynamodb", "aws.record_read", {});

      const status = normalized.warnings.length ? "partial" : "succeeded";
      const result = {
        scenarioId: scenario.scenario.id,
        objectKey: scenario.objectKey,
        references: rubric.references,
        draft: draft.draft,
        normalized: normalized.normalized,
        score: normalized.score,
        label: normalized.label,
        record: stored.record,
        warnings: normalized.warnings,
        services: {
          s3: scenario.objectKey,
          opensearch: rubric.references.map((reference) => reference.ref),
          bedrock: draft.draft.model,
          apigw: "execute-api",
          lambda: normalized.status,
          sagemaker: normalized.score,
          dynamodb: stored.record
        }
      };

      try {
        await postMessage(job.db, job.createdBy, run.room_id, {
          idempotencyKey: `aws-run:${run.id}`,
          text: messageText(run, draft, normalized, rubric.references.length)
        });
      } catch {
        // Si el autor ya no puede escribir en la sala, la corrida igual conserva el resultado.
      }

      const dto = await finishRun(job.db, run, { status, steps: state.steps, result });
      return { runId: run.id, status: dto.status, run: dto };
    } catch (error) {
      if (error instanceof AwsStepError) {
        const dto = await finishRun(job.db, run, {
          status: "failed", steps: state.steps, error: { code: error.code, message: error.message }
        });
        return { runId: run.id, status: dto.status, run: dto };
      }
      throw error;
    }
  },
  // Si la cola agota los reintentos, la corrida no puede quedarse «en curso».
  async onFailed(runtime, job, error) {
    const runId = String(job.payload?.runId ?? "");
    if (!runId) return;
    await runtime.db.tx(async (q) => {
      const [run] = await q.query<AwsRunRow>("SELECT * FROM aws_run WHERE id = $1 AND org_id = $2", [runId, job.org_id]);
      if (!run || run.status !== "running") return;
      await finishRun(q, run, { status: "failed", steps: run.steps ?? [], error });
    });
  }
});

/** Sólo para la primera corrida de una sala: lo usa la UI para ofrecer el botón. */
export const defaultScenario = (allowlist: unknown) => demoObjectKey(normalizeAllowlist(allowlist as never));
