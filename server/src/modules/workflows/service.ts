import { requireRoomAccess } from "../../lib/access.ts";
import { isUuid, json, type Db, type Queryable } from "../../lib/db.ts";
import { badRequest, conflict, forbidden, notFound } from "../../lib/errors.ts";
import { newId } from "../../lib/ids.ts";
import { emit } from "../../lib/outbox.ts";
import type { Actor } from "../../lib/principal.ts";
import type { Runtime } from "../jobs/runtime.ts";
import { getTool } from "../tools/registry.ts";
import { decideApprovalTx } from "../tools/service.ts";
import { advanceTx, findStep, loadSteps, lockRun, toRunDto, updateStep, type RunRow, type StepRow } from "./engine.ts";
import { WorkflowEvents } from "./events.ts";
import {
  effectiveDefinition, getWorkflowTemplate, listEffectiveDefinitions, resetDefinition, saveDefinition, type EffectiveDefinition
} from "./registry.ts";
import { flattenSteps, parseDefinition, type WorkflowDefinition } from "./schema.ts";

const toWorkflowDto = (effective: EffectiveDefinition, withDefinition: boolean) => ({
  id: effective.key,
  key: effective.key,
  name: effective.definition.name,
  description: effective.definition.description ?? "",
  category: effective.definition.category ?? null,
  version: effective.version,
  source: effective.source,
  templateVersion: effective.templateVersion,
  hasTemplate: Boolean(getWorkflowTemplate(effective.key)),
  inputs: effective.definition.inputs ?? {},
  stepCount: flattenSteps(effective.definition.steps).length,
  updatedAt: effective.updatedAt,
  ...(withDefinition ? { definition: effective.definition } : {})
});

function requireEditor(actor: Actor, role: string) {
  if (actor.principal.type !== "human" || (role !== "owner" && role !== "editor")) {
    throw forbidden("Sólo quienes editan la sala pueden cambiar sus flujos de trabajo.");
  }
}

async function requireOrgAdmin(q: Queryable, actor: Actor) {
  if (actor.principal.type !== "human") throw forbidden();
  const [row] = await q.query<{ org_role: string }>("SELECT org_role FROM app_user WHERE id = $1 AND org_id = $2", [actor.principal.id, actor.orgId]);
  if (row?.org_role !== "admin") throw forbidden("Sólo la administración de la organización puede cambiar las plantillas.");
}

const validate = (key: string, raw: unknown): WorkflowDefinition => {
  const body = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return parseDefinition({ ...body, key }, { toolExists: (id) => Boolean(getTool(id)) });
};

// --- Definiciones -----------------------------------------------------------

export async function listWorkflows(q: Queryable, actor: Actor, roomId: string) {
  const { room } = await requireRoomAccess(q, actor, roomId);
  return (await listEffectiveDefinitions(q, actor.orgId, room.id)).map((item) => toWorkflowDto(item, false));
}

/** Decisiones pendientes en las salas de la persona autenticada. */
export async function pendingDecisions(q: Queryable, actor: Actor) {
  if (actor.principal.type !== "human") throw forbidden();
  const rows = await q.query<{
    room_id: string; room_name: string; run_id: string; workflow_name: string;
    step_id: string; name: string; role: string; started_at: Date | null;
    input: { message?: unknown; inputs?: Record<string, unknown>; approverRoles?: string[] } | null;
  }>(
    `SELECT r.id AS room_id, r.name AS room_name, w.id AS run_id,
            w.definition->>'name' AS workflow_name, s.step_id, s.name, m.role, s.started_at, s.input
       FROM room_membership m JOIN room r ON r.id = m.room_id
       JOIN workflow_run w ON w.room_id = r.id AND w.org_id = r.org_id
       JOIN workflow_run_step s ON s.run_id = w.id
      WHERE m.principal_type = 'human' AND m.principal_id = $1 AND r.org_id = $2
        AND r.archived_at IS NULL AND w.status IN ('running', 'waiting')
        AND s.type = 'human_approval' AND s.status = 'waiting'
      ORDER BY s.started_at ASC, w.id, s.position`,
    [actor.principal.id, actor.orgId]
  );
  return rows.map(row => ({
    roomId: row.room_id,
    roomName: row.room_name,
    runId: row.run_id,
    workflowName: row.workflow_name,
    stepId: row.step_id,
    title: row.name,
    message: typeof row.input?.message === "string" ? row.input.message : "",
    inputs: row.input?.inputs ?? {},
    startedAt: row.started_at ? new Date(row.started_at).toISOString() : null,
    canDecide: ["owner", "editor"].includes(row.role) && (row.input?.approverRoles ?? ["owner", "editor"]).includes(row.role)
  }));
}

export async function getWorkflow(q: Queryable, actor: Actor, roomId: string, key: string) {
  const { room } = await requireRoomAccess(q, actor, roomId);
  return toWorkflowDto(await effectiveDefinition(q, actor.orgId, room.id, key), true);
}

/** Personalización de sala: guarda una versión nueva; la plantilla y la capa de organización no cambian. */
export async function putRoomWorkflow(db: Db, actor: Actor, roomId: string, key: string, raw: unknown) {
  const definition = validate(key, raw);
  return db.tx(async (q) => {
    const { room, role } = await requireRoomAccess(q, actor, roomId, "write");
    requireEditor(actor, role);
    const version = await saveDefinition(q, { orgId: actor.orgId, roomId: room.id, definition, by: actor.principal });
    const dto = toWorkflowDto(await effectiveDefinition(q, actor.orgId, room.id, key), true);
    await emit(q, { orgId: actor.orgId, roomId: room.id, type: WorkflowEvents.definitionUpdated, payload: { workflowId: key, version, source: "room" }, actor: actor.principal });
    return dto;
  });
}

export async function resetRoomWorkflow(db: Db, actor: Actor, roomId: string, key: string) {
  return db.tx(async (q) => {
    const { room, role } = await requireRoomAccess(q, actor, roomId, "write");
    requireEditor(actor, role);
    await resetDefinition(q, actor.orgId, room.id, key);
    return toWorkflowDto(await effectiveDefinition(q, actor.orgId, room.id, key), true);
  });
}

export async function listOrgWorkflows(q: Queryable, actor: Actor) {
  return (await listEffectiveDefinitions(q, actor.orgId, null)).map((item) => toWorkflowDto(item, false));
}

export async function getOrgWorkflow(q: Queryable, actor: Actor, key: string) {
  return toWorkflowDto(await effectiveDefinition(q, actor.orgId, null, key), true);
}

export async function putOrgWorkflow(db: Db, actor: Actor, key: string, raw: unknown) {
  const definition = validate(key, raw);
  return db.tx(async (q) => {
    await requireOrgAdmin(q, actor);
    await saveDefinition(q, { orgId: actor.orgId, roomId: null, definition, by: actor.principal });
    return toWorkflowDto(await effectiveDefinition(q, actor.orgId, null, key), true);
  });
}

// --- Ejecuciones ------------------------------------------------------------

function resolveInputs(definition: WorkflowDefinition, given: Record<string, unknown>) {
  const inputs: Record<string, unknown> = { ...given };
  const missing: string[] = [];
  for (const [name, spec] of Object.entries(definition.inputs ?? {})) {
    if (inputs[name] === undefined && spec.default !== undefined) inputs[name] = spec.default;
    if (spec.required && (inputs[name] === undefined || inputs[name] === "")) missing.push(name);
  }
  if (missing.length) throw badRequest("missing_inputs", "Faltan datos para iniciar el flujo.", { missing });
  return inputs;
}

async function runInRoom(q: Queryable, roomId: string, runId: string, key?: string): Promise<RunRow> {
  if (!isUuid(runId)) throw notFound("No encontramos esa ejecución.");
  const [run] = await q.query<RunRow>("SELECT * FROM workflow_run WHERE id = $1 AND room_id = $2", [runId, roomId]);
  if (!run || (key && run.workflow_key !== key)) throw notFound("No encontramos esa ejecución.");
  return run;
}

async function runDto(q: Queryable, runId: string) {
  const [run] = await q.query<RunRow>("SELECT * FROM workflow_run WHERE id = $1", [runId]);
  return toRunDto(run!, await loadSteps(q, runId));
}

export async function startRun(
  runtime: Runtime,
  actor: Actor,
  roomId: string,
  key: string,
  input: { inputs?: Record<string, unknown>; idempotencyKey?: string }
) {
  const result = await runtime.db.tx(async (q) => {
    const { room } = await requireRoomAccess(q, actor, roomId, "write");
    if (input.idempotencyKey) {
      const [existing] = await q.query<RunRow>("SELECT * FROM workflow_run WHERE room_id = $1 AND idempotency_key = $2", [room.id, input.idempotencyKey]);
      if (existing) return { run: await runDto(q, existing.id), created: false };
    }
    const effective = await effectiveDefinition(q, actor.orgId, room.id, key);
    const inputs = resolveInputs(effective.definition, input.inputs ?? {});
    const runId = newId();
    await q.query(
      `INSERT INTO workflow_run (id, org_id, room_id, workflow_key, definition_source, definition_version, definition, inputs,
                                 idempotency_key, started_by_type, started_by_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9, $10, $11)`,
      [runId, actor.orgId, room.id, key, effective.source, effective.version, json(effective.definition), json(inputs),
        input.idempotencyKey ?? null, actor.principal.type, actor.principal.id]
    );
    for (const [position, { step, parentId }] of flattenSteps(effective.definition.steps).entries()) {
      await q.query(
        `INSERT INTO workflow_run_step (run_id, step_id, parent_id, position, type, name) VALUES ($1, $2, $3, $4, $5, $6)`,
        [runId, step.id, parentId, position, step.type, step.name]
      );
    }
    await emit(q, {
      orgId: actor.orgId, roomId: room.id, type: WorkflowEvents.runStarted,
      payload: { run: await runDto(q, runId) }, actor: actor.principal
    });
    await advanceTx(q, runtime, runId);
    return { run: await runDto(q, runId), created: true };
  });
  runtime.queue.wake();
  return result;
}

export async function getRun(q: Queryable, actor: Actor, roomId: string, runId: string, key?: string) {
  const { room } = await requireRoomAccess(q, actor, roomId);
  const run = await runInRoom(q, room.id, runId, key);
  return toRunDto(run, await loadSteps(q, run.id));
}

export async function listRuns(q: Queryable, actor: Actor, roomId: string, options: { key?: string; limit?: number } = {}) {
  const { room } = await requireRoomAccess(q, actor, roomId);
  const runs = await q.query<RunRow>(
    `SELECT * FROM workflow_run WHERE room_id = $1 AND ($2::text IS NULL OR workflow_key = $2) ORDER BY created_at DESC LIMIT $3`,
    [room.id, options.key ?? null, options.limit ?? 20]
  );
  const result = [];
  for (const run of runs) result.push(toRunDto(run, await loadSteps(q, run.id)));
  return result;
}

/** Aprobar o rechazar un paso: aprobación humana del flujo o la aprobación de una tool del paso. */
export async function decideStep(
  runtime: Runtime,
  actor: Actor,
  roomId: string,
  input: { runId: string; stepId: string; decision: "approved" | "rejected"; comment?: string; key?: string }
) {
  const result = await runtime.db.tx(async (q) => {
    const { room, role } = await requireRoomAccess(q, actor, roomId, "write");
    if (actor.principal.type !== "human") throw forbidden("Sólo una persona puede aprobar o rechazar un paso.");
    const found = await runInRoom(q, room.id, input.runId, input.key);
    const run = (await lockRun(q, found.id))!;
    const [state] = await q.query<StepRow>("SELECT * FROM workflow_run_step WHERE run_id = $1 AND step_id = $2 FOR UPDATE", [run.id, input.stepId]);
    const step = findStep(run.definition, input.stepId);
    if (!state || !step) throw notFound("No encontramos ese paso.");
    if (run.status !== "running" && run.status !== "waiting") throw conflict("run_not_active", "La ejecución ya terminó.");

    if (step.type === "human_approval" && state.status === "waiting") {
      const roles = step.approverRoles ?? ["owner", "editor"];
      if (!roles.includes(role as "owner" | "editor")) throw forbidden("Tu rol en la sala no puede decidir este paso.");
      await updateStep(q, run, step.id, {
        status: input.decision === "approved" ? "succeeded" : "rejected",
        output: { approved: input.decision === "approved", comment: input.comment ?? "" },
        decided_by_type: actor.principal.type,
        decided_by_id: actor.principal.id,
        finished_at: new Date()
      });
      await advanceTx(q, runtime, run.id);
    } else if (step.type === "tool_call" && state.status === "waiting" && state.approval_id) {
      if (role !== "owner" && role !== "editor") throw forbidden("Tu rol en la sala no puede decidir este paso.");
      await decideApprovalTx(q, actor, room.id, state.approval_id, input.decision, input.comment ?? "");
    } else {
      throw conflict("step_not_waiting", "Ese paso no está esperando una aprobación.");
    }
    return runDto(q, run.id);
  });
  runtime.queue.wake();
  return result;
}

export async function cancelRun(runtime: Runtime, actor: Actor, roomId: string, runId: string, key?: string) {
  return runtime.db.tx(async (q) => {
    const { room, role } = await requireRoomAccess(q, actor, roomId, "write");
    requireEditor(actor, role);
    const found = await runInRoom(q, room.id, runId, key);
    const run = (await lockRun(q, found.id))!;
    if (run.status === "running" || run.status === "waiting") {
      await q.query("UPDATE workflow_run SET status = 'cancelled', finished_at = now(), updated_at = now() WHERE id = $1", [run.id]);
      await q.query(
        "UPDATE job SET status = 'cancelled', finished_at = now(), updated_at = now() WHERE id IN (SELECT job_id FROM workflow_run_step WHERE run_id = $1) AND status IN ('queued', 'waiting')",
        [run.id]
      );
      const dto = await runDto(q, run.id);
      await emit(q, { orgId: actor.orgId, roomId: room.id, type: WorkflowEvents.runFinished, payload: { run: dto }, actor: actor.principal });
      return dto;
    }
    return runDto(q, run.id);
  });
}

/** Reanuda tras un reinicio: avanza cada ejecución activa (idempotente). */
export async function resumeActiveRuns(runtime: Runtime): Promise<number> {
  const runs = await runtime.db.query<{ id: string }>("SELECT id FROM workflow_run WHERE status IN ('running', 'waiting') ORDER BY created_at");
  for (const run of runs) await runtime.db.tx((q) => advanceTx(q, runtime, run.id));
  return runs.length;
}

export async function workflowRunsSnapshot(q: Queryable, roomId: string) {
  const runs = await q.query<RunRow>(
    "SELECT * FROM workflow_run WHERE room_id = $1 ORDER BY created_at DESC LIMIT 10",
    [roomId]
  );
  const result = [];
  for (const run of runs) result.push(toRunDto(run, await loadSteps(q, run.id)));
  return { workflowRuns: result };
}
