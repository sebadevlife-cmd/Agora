import { json, type Queryable } from "../../lib/db.ts";
import { emit } from "../../lib/outbox.ts";
import type { Principal } from "../../lib/principal.ts";
import { loadAgentConfig, loadAgentConfigs } from "../agents/config.ts";
import { writableAgents } from "../agents/router.ts";
import { runAgent } from "../agents/runtime.ts";
import { enqueueTx, registerJobHandler } from "../jobs/queue.ts";
import type { Runtime } from "../jobs/runtime.ts";
import { ApprovalPending, executeTool, onApprovalDecided } from "../tools/service.ts";
import { WorkflowEvents } from "./events.ts";
import { evaluate, flattenSteps, getPath, render, type Step, type WorkflowDefinition } from "./schema.ts";

export const JOB_AGENT_TASK = "workflow.agent_task";
export const JOB_TOOL_CALL = "workflow.tool_call";
export const JOB_ADVANCE = "workflow.advance";

export type RunStatus = "running" | "waiting" | "succeeded" | "failed" | "cancelled";
export type StepStatus = "pending" | "running" | "waiting" | "succeeded" | "failed" | "skipped" | "rejected";
const ACTIVE: RunStatus[] = ["running", "waiting"];

export interface RunRow {
  id: string;
  org_id: string;
  room_id: string;
  workflow_key: string;
  definition_source: "template" | "org" | "room";
  definition_version: number;
  definition: WorkflowDefinition;
  inputs: Record<string, unknown>;
  vars: Record<string, unknown>;
  status: RunStatus;
  idempotency_key: string | null;
  started_by_type: "human" | "agent";
  started_by_id: string;
  error: { code: string; message: string } | null;
  created_at: Date;
  updated_at: Date;
  finished_at: Date | null;
}

export interface StepRow {
  run_id: string;
  step_id: string;
  parent_id: string | null;
  position: number;
  type: Step["type"];
  name: string;
  status: StepStatus;
  attempt: number;
  agent_id: string | null;
  approval_id: string | null;
  job_id: string | null;
  wake_at: Date | null;
  input: Record<string, unknown> | null;
  output: Record<string, unknown> | null;
  error: { code: string; message: string } | null;
  decided_by_type: "human" | "agent" | null;
  decided_by_id: string | null;
  started_at: Date | null;
  finished_at: Date | null;
  updated_at: Date;
}

const iso = (value: Date | null) => (value ? new Date(value).toISOString() : null);

export const toStepDto = (row: StepRow) => ({
  id: row.step_id,
  parentId: row.parent_id,
  position: row.position,
  type: row.type,
  name: row.name,
  status: row.status,
  attempt: row.attempt,
  agentId: row.agent_id,
  approvalId: row.approval_id,
  jobId: row.job_id,
  wakeAt: iso(row.wake_at),
  input: row.input,
  output: row.output,
  error: row.error,
  decidedBy: row.decided_by_type && row.decided_by_id ? { type: row.decided_by_type, id: row.decided_by_id } : null,
  startedAt: iso(row.started_at),
  finishedAt: iso(row.finished_at)
});

export const toRunDto = (run: RunRow, steps: StepRow[]) => ({
  id: run.id,
  roomId: run.room_id,
  workflowId: run.workflow_key,
  name: run.definition.name,
  version: run.definition_version,
  source: run.definition_source,
  status: run.status,
  inputs: run.inputs,
  vars: run.vars,
  error: run.error,
  startedBy: { type: run.started_by_type, id: run.started_by_id },
  createdAt: iso(run.created_at),
  updatedAt: iso(run.updated_at),
  finishedAt: iso(run.finished_at),
  steps: [...steps].sort((a, b) => a.position - b.position).map(toStepDto)
});

export async function lockRun(q: Queryable, runId: string): Promise<RunRow | undefined> {
  const [row] = await q.query<RunRow>("SELECT * FROM workflow_run WHERE id = $1 FOR UPDATE", [runId]);
  return row;
}

export async function loadSteps(q: Queryable, runId: string): Promise<StepRow[]> {
  return q.query<StepRow>("SELECT * FROM workflow_run_step WHERE run_id = $1 ORDER BY position", [runId]);
}

export const findStep = (definition: WorkflowDefinition, stepId: string): Step | undefined =>
  flattenSteps(definition.steps).find(({ step }) => step.id === stepId)?.step;

const JSON_COLUMNS = new Set(["input", "output", "error"]);
const STEP_COLUMNS = new Set([
  "status", "attempt", "agent_id", "approval_id", "job_id", "wake_at", "input", "output", "error",
  "decided_by_type", "decided_by_id", "started_at", "finished_at"
]);

export async function updateStep(q: Queryable, run: RunRow, stepId: string, patch: Partial<Record<keyof StepRow, unknown>>): Promise<StepRow> {
  const columns = Object.keys(patch).filter((column) => STEP_COLUMNS.has(column));
  const sets = columns.map((column, index) => `${column} = $${index + 3}${JSON_COLUMNS.has(column) ? "::jsonb" : ""}`);
  const values = columns.map((column) => {
    const value = patch[column as keyof StepRow];
    return JSON_COLUMNS.has(column) && value !== null && value !== undefined ? json(value) : value ?? null;
  });
  const [row] = await q.query<StepRow>(
    `UPDATE workflow_run_step SET ${[...sets, "updated_at = now()"].join(", ")} WHERE run_id = $1 AND step_id = $2 RETURNING *`,
    [run.id, stepId, ...values]
  );
  await emit(q, {
    orgId: run.org_id,
    roomId: run.room_id,
    type: WorkflowEvents.stepUpdated,
    payload: { runId: run.id, workflowId: run.workflow_key, step: toStepDto(row!) },
    actor: { type: "system", id: null }
  });
  return row!;
}

const fold = (text: string) => text.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim();

/** Agente del paso: por slug/id/nombre, por rol (o clave de plantilla) o el primero de la sala. */
async function resolveAgent(q: Queryable, runtime: Runtime, run: RunRow, step: Step) {
  const agents = await writableAgents(q, run.org_id, run.room_id);
  if (step.agent) {
    const wanted = fold(step.agent);
    return agents.find((agent) => agent.id === step.agent || fold(agent.slug) === wanted || fold(agent.name) === wanted) ?? null;
  }
  if (step.role) {
    const wanted = fold(step.role);
    const configs = await loadAgentConfigs(q, run.org_id, run.room_id, agents.map((agent) => agent.id), runtime.env.defaultModel);
    return agents.find((agent) => fold(agent.role).includes(wanted) || configs.get(agent.id)?.templateKey === step.role) ?? null;
  }
  return agents[0] ?? null;
}

type Outcome = "done" | "blocked" | "failed";

class Advancer {
  constructor(
    private readonly q: Queryable,
    private readonly runtime: Runtime,
    private readonly run: RunRow,
    readonly states: Map<string, StepRow>
  ) {}

  private scope() {
    const steps: Record<string, unknown> = {};
    for (const [id, state] of this.states) steps[id] = { status: state.status, output: state.output, input: state.input, agentId: state.agent_id };
    return { run: { id: this.run.id, inputs: this.run.inputs }, inputs: this.run.inputs, vars: this.run.vars, steps, room: { id: this.run.room_id } };
  }

  private async set(stepId: string, patch: Partial<Record<keyof StepRow, unknown>>) {
    this.states.set(stepId, await updateStep(this.q, this.run, stepId, patch));
  }

  private get starter(): Principal {
    return { type: this.run.started_by_type, id: this.run.started_by_id };
  }

  async walk(steps: Step[]): Promise<Outcome> {
    let i = 0;
    while (i < steps.length) {
      const step = steps[i]!;
      if (this.states.get(step.id)!.status === "pending") await this.start(step);
      const state = this.states.get(step.id)!;
      switch (state.status) {
        case "succeeded": {
          if (step.type !== "condition") {
            i += 1;
            continue;
          }
          const next = await this.jump(steps, i, String(state.output?.next ?? "next"));
          if (next === "end") return "done";
          if (next === "fail") return "failed";
          i = next;
          continue;
        }
        case "skipped":
          i += 1;
          continue;
        case "rejected": {
          const onReject = step.type === "human_approval" || step.type === "tool_call" ? step.onReject : undefined;
          if (!onReject || onReject === "fail") return "failed";
          const next = await this.jump(steps, i, onReject);
          if (next === "end") return "done";
          if (next === "fail") return "failed";
          i = next;
          continue;
        }
        case "failed":
          return "failed";
        case "pending":
          return "blocked";
        case "running":
        case "waiting": {
          if (step.type === "parallel") {
            const results: Outcome[] = [];
            for (const branch of step.branches) results.push(await this.walk(branch.steps));
            if (results.includes("failed")) {
              await this.set(step.id, { status: "failed", error: { code: "branch_failed", message: "Falló una de las ramas en paralelo." }, finished_at: new Date() });
              return "failed";
            }
            if (results.every((result) => result === "done")) {
              await this.set(step.id, { status: "succeeded", output: { branches: results.length }, finished_at: new Date() });
              continue;
            }
            return "blocked";
          }
          if (step.type === "wait" && state.wake_at && new Date(state.wake_at) <= new Date()) {
            await this.set(step.id, { status: "succeeded", output: { wokeAt: new Date().toISOString() }, finished_at: new Date() });
            continue;
          }
          if ((step.type === "agent_task" || step.type === "tool_call") && state.job_id) {
            const [job] = await this.q.query<{ status: string; error: unknown }>("SELECT status, error FROM job WHERE id = $1", [state.job_id]);
            if (job && (job.status === "failed" || job.status === "cancelled")) {
              await this.set(step.id, { status: "failed", error: job.error ?? { code: "job_failed", message: "El trabajo del paso falló." }, finished_at: new Date() });
              return "failed";
            }
          }
          return "blocked";
        }
      }
    }
    return "done";
  }

  private async skip(step: Step) {
    if (this.states.get(step.id)?.status === "pending") await this.set(step.id, { status: "skipped", finished_at: new Date() });
    if (step.type === "parallel") for (const branch of step.branches) for (const child of branch.steps) await this.skip(child);
  }

  private async jump(steps: Step[], index: number, target: string): Promise<number | "end" | "fail"> {
    if (target === "next") return index + 1;
    if (target === "fail") return "fail";
    const to = target === "end" ? steps.length : steps.findIndex((step) => step.id === target);
    if (to < 0) return "fail";
    for (let k = index + 1; k < to; k += 1) await this.skip(steps[k]!);
    return target === "end" ? "end" : to;
  }

  private async start(step: Step) {
    const scope = this.scope();
    const state = this.states.get(step.id)!;
    const now = new Date();
    const attempt = state.attempt + 1;
    switch (step.type) {
      case "condition": {
        const result = evaluate(step.when, scope);
        await this.set(step.id, {
          status: "succeeded", attempt, started_at: now, finished_at: now,
          output: { result, next: result ? step.then : step.else ?? "next" }
        });
        return;
      }
      case "human_approval":
        await this.set(step.id, {
          status: "waiting", attempt, started_at: now,
          input: {
            message: render(step.message ?? "Revisá el avance y aprobá para continuar.", scope),
            approverRoles: step.approverRoles ?? ["owner", "editor"],
            inputs: render(step.inputs ?? {}, scope)
          }
        });
        return;
      case "wait": {
        const wakeAt = step.until ? new Date(step.until) : new Date(now.getTime() + (step.durationMs ?? 0));
        if (wakeAt <= now) {
          await this.set(step.id, { status: "succeeded", attempt, started_at: now, finished_at: now, output: { wokeAt: now.toISOString() } });
          return;
        }
        await enqueueTx(this.q, {
          orgId: this.run.org_id, roomId: this.run.room_id, kind: JOB_ADVANCE,
          idempotencyKey: `wf:${this.run.id}:${step.id}:${attempt}:wake`, payload: { runId: this.run.id }, runAt: wakeAt
        });
        await this.set(step.id, { status: "waiting", attempt, started_at: now, wake_at: wakeAt });
        return;
      }
      case "parallel":
        await this.set(step.id, { status: "running", attempt, started_at: now });
        return;
      case "agent_task":
      case "tool_call": {
        const needsAgent = step.type === "agent_task" || Boolean(step.agent || step.role);
        const agentRef = step.agent ? String(render(step.agent, scope) ?? "") : undefined;
        const agent = needsAgent ? await resolveAgent(this.q, this.runtime, this.run, { ...step, agent: agentRef || undefined }) : null;
        if (needsAgent && !agent) {
          await this.set(step.id, {
            status: "failed", attempt, started_at: now, finished_at: now,
            error: { code: "no_agent", message: "No hay un agente disponible en la sala para este paso." }
          });
          return;
        }
        const input = render(step.inputs ?? {}, scope) as Record<string, unknown>;
        const stepInput = step.type === "agent_task"
          ? { ...input, instruction: String(render(step.instruction, { ...scope, input })), model: step.model ?? null }
          : { ...input, tool: step.tool, args: render(step.args ?? {}, { ...scope, input }), actor: agent ? { type: "agent", id: agent.id } : this.starter };
        const { job } = await enqueueTx(this.q, {
          orgId: this.run.org_id,
          roomId: this.run.room_id,
          agentId: agent?.id ?? null,
          kind: step.type === "agent_task" ? JOB_AGENT_TASK : JOB_TOOL_CALL,
          idempotencyKey: `wf:${this.run.id}:${step.id}:${attempt}`,
          payload: { runId: this.run.id, stepId: step.id, attempt },
          createdBy: this.starter
        }, { maxAttempts: this.runtime.env.maxAttempts });
        await this.set(step.id, { status: "running", attempt, started_at: now, agent_id: agent?.id ?? null, job_id: job.id, input: stepInput });
        return;
      }
    }
  }
}

/**
 * Avanza la ejecución todo lo posible dentro de la transacción: evalúa condiciones,
 * abre aprobaciones, encola trabajos y cierra la ejecución si terminó. Es idempotente:
 * llamarlo de más no cambia nada, así que también sirve para reanudar tras un reinicio.
 */
export async function advanceTx(q: Queryable, runtime: Runtime, runId: string): Promise<RunRow | undefined> {
  const run = await lockRun(q, runId);
  if (!run || !ACTIVE.includes(run.status)) return run;
  const states = new Map((await loadSteps(q, runId)).map((row) => [row.step_id, row]));
  const advancer = new Advancer(q, runtime, run, states);
  const outcome = await advancer.walk(run.definition.steps);
  const all = [...advancer.states.values()];
  const status: RunStatus = outcome === "done" ? "succeeded" : outcome === "failed" ? "failed"
    : all.some((step) => step.status === "running" && step.type !== "parallel") ? "running" : "waiting";
  if (status === run.status) return run;
  const terminal = status === "succeeded" || status === "failed";
  const failedStep = all.find((step) => step.status === "failed" || step.status === "rejected");
  const error = status === "failed"
    ? failedStep?.error ?? { code: failedStep?.status === "rejected" ? "step_rejected" : "run_failed", message: `El paso «${failedStep?.name ?? "?"}» no se completó.` }
    : null;
  const [updated] = await q.query<RunRow>(
    `UPDATE workflow_run SET status = $2, error = $3::jsonb, updated_at = now(), finished_at = CASE WHEN $4 THEN now() ELSE NULL END
      WHERE id = $1 RETURNING *`,
    [run.id, status, error ? json(error) : null, terminal]
  );
  if (terminal) {
    await emit(q, {
      orgId: run.org_id, roomId: run.room_id, type: WorkflowEvents.runFinished,
      payload: { run: toRunDto(updated!, all) }, actor: { type: "system", id: null }
    });
  }
  return updated;
}

/** Cierra un paso de trabajo (agente o tool) si sigue vigente y avanza la ejecución. */
export async function completeStepTx(
  q: Queryable,
  runtime: Runtime,
  input: { runId: string; stepId: string; attempt: number; status: "succeeded" | "failed" | "rejected"; output?: Record<string, unknown>; error?: { code: string; message: string } }
): Promise<boolean> {
  const run = await lockRun(q, input.runId);
  if (!run || !ACTIVE.includes(run.status)) return false;
  const [state] = await q.query<StepRow>("SELECT * FROM workflow_run_step WHERE run_id = $1 AND step_id = $2 FOR UPDATE", [run.id, input.stepId]);
  if (!state || state.attempt !== input.attempt || (state.status !== "running" && state.status !== "waiting")) return false;
  await updateStep(q, run, input.stepId, {
    status: input.status, output: input.output ?? null, error: input.error ?? null, finished_at: new Date()
  });
  const step = findStep(run.definition, input.stepId);
  if (input.status === "succeeded" && step?.outputs && input.output) {
    const vars = { ...run.vars };
    for (const [name, path] of Object.entries(step.outputs)) vars[name] = getPath(input.output, path) ?? null;
    await q.query("UPDATE workflow_run SET vars = $2::jsonb, updated_at = now() WHERE id = $1", [run.id, json(vars)]);
  }
  await advanceTx(q, runtime, run.id);
  return true;
}

// --- Trabajos del motor -----------------------------------------------------

interface StepJobPayload {
  runId: string;
  stepId: string;
  attempt: number;
}

async function currentStep(runtime: Runtime, payload: StepJobPayload) {
  const [run] = await runtime.db.query<RunRow>("SELECT * FROM workflow_run WHERE id = $1", [payload.runId]);
  const [state] = await runtime.db.query<StepRow>("SELECT * FROM workflow_run_step WHERE run_id = $1 AND step_id = $2", [payload.runId, payload.stepId]);
  if (!run || !ACTIVE.includes(run.status) || !state || state.attempt !== payload.attempt) return null;
  if (state.status !== "running" && state.status !== "waiting") return null;
  const step = findStep(run.definition, payload.stepId);
  return step ? { run, state, step } : null;
}

const failStep = (runtime: Runtime, payload: StepJobPayload, error: { code: string; message: string }) =>
  runtime.db.tx((q) => completeStepTx(q, runtime, { ...payload, status: "failed", error }));

registerJobHandler(JOB_AGENT_TASK, {
  async run(ctx) {
    const payload = ctx.job.payload as unknown as StepJobPayload;
    const current = await currentStep(ctx.runtime, payload);
    if (!current || current.step.type !== "agent_task") return { skipped: true };
    const { run, state, step } = current;
    const input = state.input ?? {};
    const result = await runAgent(ctx.runtime, ctx, {
      orgId: run.org_id,
      roomId: run.room_id,
      agentId: state.agent_id!,
      instruction: String(input.instruction ?? step.instruction),
      model: step.model ?? null,
      taskType: step.taskType ?? null,
      allowArtifactEdit: step.editArtifact !== false,
      postReply: step.postMessage !== false,
      taskContext: `Paso «${step.name}» del flujo «${run.definition.name}».${step.description ? ` ${step.description}` : ""}`
    });
    await ctx.commitStep("complete", (db) =>
      db.tx((q) => completeStepTx(q, ctx.runtime, { ...payload, status: "succeeded", output: { ...result } })));
    return result;
  },
  async onFailed(runtime, job, error) {
    await failStep(runtime, job.payload as unknown as StepJobPayload, error);
  }
});

registerJobHandler(JOB_TOOL_CALL, {
  async run(ctx) {
    const payload = ctx.job.payload as unknown as StepJobPayload;
    const current = await currentStep(ctx.runtime, payload);
    if (!current || current.step.type !== "tool_call") return { skipped: true };
    const { run, state } = current;
    const input = state.input as { tool: string; args: unknown; actor: Principal };
    const actor = { orgId: run.org_id, principal: input.actor };
    const agentConfig = input.actor.type === "agent"
      ? (await loadAgentConfig(ctx.runtime.db, run.org_id, run.room_id, input.actor.id, ctx.runtime.env.defaultModel))?.config
      : null;
    let result;
    try {
      result = await executeTool(ctx.runtime, {
        toolId: input.tool, args: input.args, actor, roomId: run.room_id, job: ctx, stepKey: "call",
        agentConfig: agentConfig as unknown as (Record<string, unknown> & { toolIds: string[] }) | null
      });
    } catch (error) {
      if (error instanceof ApprovalPending) {
        await ctx.runtime.db.tx(async (q) => {
          const locked = await lockRun(q, run.id);
          const [row] = await q.query<StepRow>("SELECT * FROM workflow_run_step WHERE run_id = $1 AND step_id = $2 FOR UPDATE", [run.id, payload.stepId]);
          if (!locked || !row || row.attempt !== payload.attempt || row.approval_id === error.approvalId) return;
          await updateStep(q, locked, payload.stepId, { status: "waiting", approval_id: error.approvalId });
          await advanceTx(q, ctx.runtime, run.id);
        });
      }
      throw error;
    }
    const status = result.ok ? "succeeded" : result.error.code === "approval_rejected" ? "rejected" : "failed";
    await ctx.commitStep("complete", (db) =>
      db.tx((q) => completeStepTx(q, ctx.runtime, {
        ...payload,
        status,
        ...(result.ok
          ? { output: { data: result.data, artifactId: result.artifactId, revisionId: result.revisionId, summary: result.summary } }
          : { error: result.error })
      })));
    return result;
  },
  async onFailed(runtime, job, error) {
    await failStep(runtime, job.payload as unknown as StepJobPayload, error);
  }
});

registerJobHandler(JOB_ADVANCE, {
  async run(ctx) {
    const runId = String(ctx.job.payload.runId ?? "");
    const run = await ctx.runtime.db.tx((q) => advanceTx(q, ctx.runtime, runId));
    return { status: run?.status ?? null };
  }
});

// Una tool aprobada o rechazada desde /approvals reanuda su paso de workflow.
onApprovalDecided(async (q, approval) => {
  const rows = await q.query<StepRow>(
    "SELECT * FROM workflow_run_step WHERE approval_id = $1 AND status = 'waiting' FOR UPDATE",
    [approval.id]
  );
  for (const row of rows) {
    const run = await lockRun(q, row.run_id);
    if (!run || !ACTIVE.includes(run.status)) continue;
    await updateStep(q, run, row.step_id, {
      status: "running", decided_by_type: approval.decided_by_type, decided_by_id: approval.decided_by_id
    });
    await q.query("UPDATE workflow_run SET status = 'running', updated_at = now() WHERE id = $1", [run.id]);
  }
});
