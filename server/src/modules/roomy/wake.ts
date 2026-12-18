import { requireRoomAccess } from "../../lib/access.ts";
import { isUuid, type Queryable } from "../../lib/db.ts";
import { AppError, conflict, forbidden, notFound } from "../../lib/errors.ts";
import { newId } from "../../lib/ids.ts";
import type { Actor } from "../../lib/principal.ts";
import { loadAgentConfig } from "../agents/config.ts";
import { runAgent } from "../agents/runtime.ts";
import { registerJobHandler, toJobDto } from "../jobs/queue.ts";
import type { Runtime } from "../jobs/runtime.ts";
import { costUsd } from "../llm/catalog.ts";
import { listProviderRows } from "../llm/connections.ts";
import { getKind } from "../llm/kinds.ts";
import { findModel, orgCatalog } from "../llm/registry.ts";
import { loadRouting, selectChain, taskTypeFor } from "../llm/routing.ts";
import { requireRoomyFeature } from "./service.ts";

export const ROOMY_WAKE_JOB = "roomy.wake";
export const WAKE_ESTIMATE_INPUT_TOKENS = 2000;
export const WAKE_ESTIMATE_OUTPUT_TOKENS = 1000;

export interface WakeRow {
  id: string;
  org_id: string;
  owner_user_id: string;
  action_id: string;
  thread_id: string;
  room_id: string;
  agent_id: string;
  reason: string;
  status: "proposed" | "pending_confirmation" | "queued" | "running" | "succeeded" | "failed" | "cancelled";
  depth: number;
  parent_wake_id: string | null;
  job_id: string | null;
  cause_job_id: string | null;
  estimated_cost_usd: string;
  actual_cost_usd: string;
  idempotency_key: string;
  confirmation_id: string | null;
  error_code: string | null;
  created_at: Date;
  started_at: Date | null;
  finished_at: Date | null;
}

export interface WakeAgentRow {
  id: string;
  name: string;
  slug: string;
  role: string;
  department: string | null;
  member_role: string;
}

function ownerOf(actor: Actor): { orgId: string; userId: string } {
  if (actor.principal.type !== "human") throw forbidden("Roomy sólo trabaja para una persona de la organización.");
  return { orgId: actor.orgId, userId: actor.principal.id };
}

function stringField(payload: Record<string, unknown>, key: string): string {
  const value = payload[key];
  if (typeof value !== "string" || !value.trim()) throw conflict("confirmation_changed", "El contenido confirmado no es válido. Pedí una confirmación nueva.");
  return value;
}

function cleanReason(value: string): string {
  const reason = value.trim();
  if (reason.length < 1 || reason.length > 1000) throw new AppError(400, "invalid_roomy_wake", "El motivo tiene que tener entre 1 y 1000 caracteres.");
  return reason;
}

export function wakeDto(row: WakeRow) {
  return {
    id: row.id,
    ownerUserId: row.owner_user_id,
    actionId: row.action_id,
    threadId: row.thread_id,
    roomId: row.room_id,
    agentId: row.agent_id,
    reason: row.reason,
    status: row.status,
    depth: row.depth,
    parentWakeId: row.parent_wake_id,
    jobId: row.job_id,
    causeJobId: row.cause_job_id,
    estimatedCostUsd: Number(row.estimated_cost_usd),
    actualCostUsd: Number(row.actual_cost_usd),
    idempotencyKey: row.idempotency_key,
    confirmationId: row.confirmation_id,
    errorCode: row.error_code,
    createdAt: row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at
  };
}

/** Agente activo con rol de escritura en la sala. No acepta personas ni agentes de otra sala. */
export async function requireWakeAgent(q: Queryable, orgId: string, roomId: string, agentId: string): Promise<WakeAgentRow> {
  if (!isUuid(agentId)) throw notFound("Ese agente no participa de la sala.");
  const [row] = await q.query<WakeAgentRow>(
    `SELECT a.id, a.name, a.slug, a.role, a.department, m.role AS member_role
       FROM room_membership m
       JOIN agent a ON a.id = m.principal_id AND a.org_id = $3
      WHERE m.room_id = $1 AND m.principal_type = 'agent' AND m.principal_id = $2
        AND m.role = 'agent' AND a.archived_at IS NULL`,
    [roomId, agentId, orgId]
  );
  if (!row) throw notFound("Ese agente no participa de la sala.");
  return row;
}

async function resolvePricing(runtime: Runtime, q: Queryable, orgId: string, ref: string): Promise<{ input: number; output: number }> {
  if (ref === "rules" || ref === "pybot") return { input: 0, output: 0 };
  const rows = await listProviderRows(q, orgId);
  const discovered = rows
    .filter((row) => row.discovered_models?.length)
    .map((row) => ({ kind: row.kind, models: row.discovered_models }));
  const catalog = await orgCatalog(q, orgId, discovered);
  const connections = rows.map((row) => ({ id: row.id, kind: row.kind, name: row.name, defaults: row.defaults ?? {} }));
  let kind: string | null = null;
  let modelId = ref;

  const slash = ref.indexOf("/");
  if (slash > 0) {
    const key = ref.slice(0, slash);
    const rest = ref.slice(slash + 1);
    const conn = connections.find((item) => item.id === key)
      ?? connections.find((item) => item.name.toLowerCase() === key.toLowerCase());
    if (conn) {
      kind = conn.kind;
      modelId = rest;
    } else if (getKind(key)) {
      kind = key;
      modelId = rest;
    }
  }
  if (!kind) {
    const colon = ref.indexOf(":");
    if (colon > 0 && getKind(ref.slice(0, colon))) {
      kind = ref.slice(0, colon);
      modelId = ref.slice(colon + 1);
    }
  }
  if (!kind) {
    const conn = connections.find((item) => item.defaults.model === ref)
      ?? connections.find((item) => rows.some((row) => row.id === item.id && (row.discovered_models ?? []).some((model) => model.id === ref)));
    if (conn) {
      kind = conn.kind;
      modelId = ref;
    } else {
      const found = catalog.find((model) => model.id === ref && model.enabled);
      if (found) {
        kind = found.kind;
        modelId = ref;
      } else {
        kind = connections[0]?.kind ?? "openai_compatible";
        modelId = ref;
      }
    }
  }
  const info = findModel(catalog, kind, modelId);
  return { input: info.pricing.input ?? 0, output: info.pricing.output ?? 0 };
}

/** Costo estimado con el modelo configurado del agente y una vuelta acotada. */
export async function estimateWakeCost(runtime: Runtime, q: Queryable, orgId: string, roomId: string, agentId: string): Promise<number> {
  const resolved = await loadAgentConfig(q, orgId, roomId, agentId, runtime.env.defaultModel);
  if (!resolved) return 0;
  const routing = await loadRouting(q, orgId);
  const taskType = taskTypeFor(resolved.agent, resolved.templateKey);
  const chain = selectChain(routing.config, {
    agentId,
    taskType,
    configModel: resolved.config.model,
    configModelInherited: resolved.sources.model === "default",
    envDefault: runtime.env.defaultModel
  });
  const ref = chain.refs[0] ?? "rules";
  const pricing = await resolvePricing(runtime, q, orgId, ref);
  return costUsd({ pricing }, { inputTokens: WAKE_ESTIMATE_INPUT_TOKENS, outputTokens: WAKE_ESTIMATE_OUTPUT_TOKENS });
}

/**
 * Topes propios del despertar: 5 por persona por hora (configurable), más respuestas por hora
 * y gasto diario de Roomy. Bloquea las filas de configuración y perfil para serializar carreras.
 */
export async function checkWakeLimits(q: Queryable, actor: Actor, estimatedCostUsd: number): Promise<void> {
  const owner = ownerOf(actor);
  const [config] = await q.query<{
    enabled: boolean; hourly_reply_limit: number; daily_cost_limit_usd: string; hourly_wake_limit: number;
  }>(
    "SELECT enabled, hourly_reply_limit, daily_cost_limit_usd, hourly_wake_limit FROM roomy_config WHERE org_id = $1 FOR UPDATE",
    [owner.orgId]
  );
  if (!config?.enabled) throw new AppError(403, "roomy_disabled", "Roomy no está habilitado en esta organización.");
  const [profile] = await q.query<{ enabled: boolean }>(
    "SELECT enabled FROM roomy_profile WHERE org_id = $1 AND user_id = $2 FOR UPDATE",
    [owner.orgId, owner.userId]
  );
  if (!profile?.enabled) throw new AppError(403, "roomy_disabled", "Roomy no está habilitado para esta persona.");
  await requireRoomyFeature(q, actor, "wake");

  const [wakeCount] = await q.query<{ count: string }>(
    `SELECT count(*) AS count FROM roomy_wake
      WHERE org_id = $1 AND owner_user_id = $2 AND created_at >= now() - interval '1 hour'
        AND status IN ('queued', 'running', 'succeeded', 'failed')`,
    [owner.orgId, owner.userId]
  );
  if (Number(wakeCount?.count ?? 0) >= config.hourly_wake_limit) {
    throw new AppError(429, "roomy_wake_hourly_limit", `Roomy alcanzó el límite de ${config.hourly_wake_limit} despertares por hora. Probá más tarde.`);
  }

  const [replyCount] = await q.query<{ count: string }>(
    `SELECT count(*) AS count FROM roomy_message
      WHERE org_id = $1 AND user_id = $2 AND role = 'assistant' AND created_at >= now() - interval '1 hour'`,
    [owner.orgId, owner.userId]
  );
  if (Number(replyCount?.count ?? 0) >= config.hourly_reply_limit) {
    throw new AppError(429, "roomy_hourly_limit", `Roomy alcanzó el límite de ${config.hourly_reply_limit} respuestas por hora. Probá más tarde.`);
  }

  const [cost] = await q.query<{ total: string }>(
    `SELECT coalesce(sum(cost_usd), 0) AS total FROM llm_usage
      WHERE org_id = $1 AND roomy_owner_user_id = $2 AND created_at >= date_trunc('day', now())`,
    [owner.orgId, owner.userId]
  );
  const today = Number(cost?.total ?? 0);
  const limit = Number(config.daily_cost_limit_usd);
  if (today >= limit || today + estimatedCostUsd > limit + 1e-9) {
    throw new AppError(429, "roomy_daily_cost_limit", `Roomy alcanzó el tope diario de US$ ${limit}. Probá mañana o pedile a administración que lo amplíe.`);
  }
}

/** Inserta el despertar y encola un trabajo con autoría humana del dueño. Corre en la transacción de la confirmación. */
export async function runWake(
  q: Queryable,
  runtime: Runtime,
  actor: Actor,
  confirmationId: string,
  threadId: string,
  payload: Record<string, unknown>,
  actionId: string | null
) {
  if (!actionId) throw conflict("confirmation_changed", "La acción del despertar no es válida. Pedí una confirmación nueva.");
  const roomId = stringField(payload, "roomId");
  const agentId = stringField(payload, "agentId");
  const reason = cleanReason(stringField(payload, "reason"));
  const estimatedRaw = payload.estimatedCostUsd;
  const estimated = typeof estimatedRaw === "number" && Number.isFinite(estimatedRaw) && estimatedRaw >= 0 ? estimatedRaw : 0;

  await requireRoomyFeature(q, actor, "wake");
  const { room } = await requireRoomAccess(q, actor, roomId, "write");
  const agent = await requireWakeAgent(q, actor.orgId, room.id, agentId);
  await checkWakeLimits(q, actor, estimated);

  const wakeId = newId();
  const [wake] = await q.query<WakeRow>(
    `INSERT INTO roomy_wake
       (id, org_id, owner_user_id, action_id, thread_id, room_id, agent_id, reason, status, depth,
        estimated_cost_usd, idempotency_key, confirmation_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'queued', 1, $9, $10, $11)
     RETURNING *`,
    [wakeId, actor.orgId, actor.principal.id, actionId, threadId, room.id, agent.id, reason, estimated,
      `roomy-confirm:${confirmationId}`, confirmationId]
  );
  const { job } = await runtime.queue.enqueueTx(q, {
    orgId: actor.orgId,
    roomId: room.id,
    agentId: agent.id,
    kind: ROOMY_WAKE_JOB,
    idempotencyKey: `roomy-wake:${wakeId}`,
    payload: {
      wakeId,
      confirmationId,
      ownerUserId: actor.principal.id,
      roomId: room.id,
      agentId: agent.id,
      reason
    },
    createdBy: actor.principal
  });
  const [updated] = await q.query<WakeRow>("UPDATE roomy_wake SET job_id = $2 WHERE id = $1 RETURNING *", [wakeId, job.id]);
  return {
    result: { wake: wakeDto(updated!), job: toJobDto(job) },
    targetType: "roomy_wake",
    targetId: wakeId,
    resultSummary: `Despertar a ${agent.name} en ${room.name} encolado. Costo estimado US$ ${estimated.toFixed(4)}.`
  };
}

export async function listOwnWakes(q: Queryable, actor: Actor) {
  const owner = ownerOf(actor);
  const rows = await q.query<WakeRow & { room_name: string; agent_name: string; owner_name: string }>(
    `SELECT w.*, r.name AS room_name, a.name AS agent_name, u.name AS owner_name
       FROM roomy_wake w
       JOIN room r ON r.id = w.room_id
       JOIN agent a ON a.id = w.agent_id
       JOIN app_user u ON u.id = w.owner_user_id
      WHERE w.org_id = $1 AND w.owner_user_id = $2
      ORDER BY w.created_at DESC, w.id DESC
      LIMIT 100`,
    [owner.orgId, owner.userId]
  );
  return rows.map((row) => ({ ...wakeDto(row), roomName: row.room_name, agentName: row.agent_name, ownerName: row.owner_name }));
}

async function jobCost(runtime: Runtime, jobId: string): Promise<number> {
  const [row] = await runtime.db.query<{ total: string }>(
    "SELECT coalesce(sum(cost_usd), 0) AS total FROM llm_usage WHERE job_id = $1",
    [jobId]
  );
  return Number(row?.total ?? 0);
}

async function markWake(runtime: Runtime, id: string, status: "cancelled" | "failed" | "succeeded", cost: number, errorCode: string | null = null) {
  await runtime.db.tx(async (q) => {
    const [row] = await q.query<WakeRow>(
      `UPDATE roomy_wake
          SET status = $2, actual_cost_usd = $3, error_code = $4, finished_at = now()
        WHERE id = $1 AND status IN ('queued', 'running')
        RETURNING *`,
      [id, status, cost, errorCode]
    );
    if (row) await q.query("UPDATE roomy_action SET cost_usd = $2 WHERE id = $1", [row.action_id, cost]);
  });
}

registerJobHandler(ROOMY_WAKE_JOB, {
  async run(ctx) {
    const { job, runtime } = ctx;
    const wakeId = String(job.payload.wakeId ?? "");
    if (!isUuid(wakeId)) return { skipped: "wake_not_found" };
    const [wake] = await runtime.db.query<WakeRow>(
      "SELECT * FROM roomy_wake WHERE id = $1 AND org_id = $2",
      [wakeId, job.org_id]
    );
    if (!wake) return { skipped: "wake_not_found" };
    if (wake.status !== "queued") return { skipped: "wake_not_queued" };

    const ownerActor: Actor = { orgId: wake.org_id, principal: { type: "human", id: wake.owner_user_id } };
    try {
      await requireRoomyFeature(runtime.db, ownerActor, "wake");
      await requireRoomAccess(runtime.db, ownerActor, wake.room_id, "write");
      await requireWakeAgent(runtime.db, wake.org_id, wake.room_id, wake.agent_id);
    } catch (error) {
      const code = error instanceof AppError ? error.code : "roomy_wake_blocked";
      await markWake(runtime, wake.id, "cancelled", 0, code);
      return { skipped: code };
    }

    const claimed = await runtime.db.query(
      "UPDATE roomy_wake SET status = 'running', started_at = now() WHERE id = $1 AND status = 'queued' RETURNING id",
      [wake.id]
    );
    if (!claimed.length) return { skipped: "wake_not_queued" };

    try {
      const [owner] = await runtime.db.query<{ name: string }>(
        "SELECT name FROM app_user WHERE id = $1 AND org_id = $2",
        [wake.owner_user_id, wake.org_id]
      );
      const result = await runAgent(runtime, ctx, {
        orgId: wake.org_id,
        roomId: wake.room_id,
        agentId: wake.agent_id,
        instruction: wake.reason,
        taskContext: `Despertar pedido por Roomy en nombre de ${owner?.name ?? "la persona dueña"}. Motivo: ${wake.reason}`,
        postReply: true,
        disableFollowUps: true
      });
      const cost = await jobCost(runtime, job.id);
      await markWake(runtime, wake.id, "succeeded", cost);
      return { wakeId: wake.id, messageId: result.messageId, costUsd: cost };
    } catch (error) {
      const cost = await jobCost(runtime, job.id).catch(() => 0);
      const code = error instanceof AppError ? error.code : "roomy_wake_failed";
      await markWake(runtime, wake.id, "failed", cost, code);
      throw new AppError(400, "roomy_wake_failed", "No pude completar el despertar del agente.");
    }
  }
});
