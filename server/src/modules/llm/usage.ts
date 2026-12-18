import { z } from "zod";
import { type Db, type Queryable } from "../../lib/db.ts";
import { badRequest, conflict, notFound } from "../../lib/errors.ts";
import { newId } from "../../lib/ids.ts";
import { emit } from "../../lib/outbox.ts";
import type { Actor } from "../../lib/principal.ts";
import { requireOrgAdmin } from "./admin.ts";
import type { Locality } from "./types.ts";

export const LLM_EVENTS = {
  budgetWarning: "llm.budget_warning",
  budgetExceeded: "llm.budget_exceeded"
} as const;

export interface UsageRecord {
  orgId: string;
  roomId?: string | null;
  agentId?: string | null;
  jobId?: string | null;
  providerId: string;
  providerKind: string;
  providerName: string;
  locality: Locality | "in_process";
  model: string;
  taskType?: string | null;
  operation?: "chat" | "embed";
  status: "ok" | "error";
  errorKind?: string | null;
  inputTokens: number;
  outputTokens: number;
  latencyMs: number;
  costUsd: number;
  fallbackIndex: number;
  pseudonymized: boolean;
  /** Atribución opcional de Roomy: la llamada sigue siendo una sola fila. */
  roomyOwnerUserId?: string | null;
  roomyTurnId?: string | null;
  roomyActionId?: string | null;
  roomyPurpose?: string | null;
}

export async function recordUsage(q: Queryable, record: UsageRecord): Promise<void> {
  await q.query(
    `INSERT INTO llm_usage (id, org_id, room_id, agent_id, job_id, provider_id, provider_kind, provider_name, locality, model, task_type,
       operation, status, error_kind, input_tokens, output_tokens, latency_ms, cost_usd, fallback_index, pseudonymized,
       roomy_owner_user_id, roomy_turn_id, roomy_action_id, roomy_purpose)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24)`,
    [newId(), record.orgId, record.roomId ?? null, record.agentId ?? null, record.jobId ?? null, record.providerId, record.providerKind,
      record.providerName, record.locality, record.model, record.taskType ?? null, record.operation ?? "chat", record.status,
      record.errorKind ?? null, Math.max(0, Math.round(record.inputTokens)), Math.max(0, Math.round(record.outputTokens)),
      Math.max(0, Math.round(record.latencyMs)), record.costUsd, record.fallbackIndex, record.pseudonymized,
      record.roomyOwnerUserId ?? null, record.roomyTurnId ?? null, record.roomyActionId ?? null, record.roomyPurpose ?? null]
  );
}

// --- Consulta --------------------------------------------------------------------

export const usageQuery = z.object({
  groupBy: z.enum(["agent", "room", "provider", "model", "day"]).default("provider"),
  from: z.iso.datetime({ offset: true }).or(z.iso.date()).optional(),
  to: z.iso.datetime({ offset: true }).or(z.iso.date()).optional(),
  roomId: z.uuid().optional(),
  agentId: z.uuid().optional()
});

const GROUPS = {
  agent: { key: "u.agent_id::text", label: "coalesce(a.name, 'Sin agente')" },
  room: { key: "u.room_id::text", label: "coalesce(r.name, 'Sin sala')" },
  provider: { key: "u.provider_id", label: "max(u.provider_name)" },
  model: { key: "u.provider_kind || '/' || u.model", label: "max(u.model)" },
  day: { key: "to_char(date_trunc('day', u.created_at), 'YYYY-MM-DD')", label: "to_char(date_trunc('day', u.created_at), 'YYYY-MM-DD')" }
} as const;

export async function queryUsage(q: Queryable, actor: Actor, input: z.infer<typeof usageQuery>) {
  await requireOrgAdmin(q, actor);
  const group = GROUPS[input.groupBy];
  const params: unknown[] = [actor.orgId];
  const where = ["u.org_id = $1"];
  if (input.from) where.push(`u.created_at >= $${params.push(input.from)}::timestamptz`);
  if (input.to) where.push(`u.created_at < $${params.push(input.to)}::timestamptz`);
  if (input.roomId) where.push(`u.room_id = $${params.push(input.roomId)}`);
  if (input.agentId) where.push(`u.agent_id = $${params.push(input.agentId)}`);
  const labelGroup = input.groupBy === "agent" ? ", a.name" : input.groupBy === "room" ? ", r.name" : "";
  const rows = await q.query<{
    key: string | null; label: string; calls: string; errors: string; input_tokens: string; output_tokens: string;
    cost_usd: string; avg_latency_ms: string; fallbacks: string; pseudonymized: string
  }>(
    `SELECT ${group.key} AS key, ${group.label} AS label, count(*) AS calls, count(*) FILTER (WHERE u.status = 'error') AS errors,
            coalesce(sum(u.input_tokens), 0) AS input_tokens, coalesce(sum(u.output_tokens), 0) AS output_tokens,
            coalesce(sum(u.cost_usd), 0) AS cost_usd, coalesce(round(avg(u.latency_ms)), 0) AS avg_latency_ms,
            count(*) FILTER (WHERE u.fallback_index > 0 AND u.status = 'ok') AS fallbacks,
            count(*) FILTER (WHERE u.pseudonymized) AS pseudonymized
       FROM llm_usage u
       LEFT JOIN agent a ON a.id = u.agent_id
       LEFT JOIN room r ON r.id = u.room_id
      WHERE ${where.join(" AND ")}
      GROUP BY ${group.key}${labelGroup}
      ORDER BY coalesce(sum(u.cost_usd), 0) DESC, count(*) DESC
      LIMIT 500`,
    params
  );
  const groups = rows.map((row) => ({
    key: row.key, label: row.label, calls: Number(row.calls), errors: Number(row.errors),
    inputTokens: Number(row.input_tokens), outputTokens: Number(row.output_tokens), costUsd: Number(row.cost_usd),
    avgLatencyMs: Number(row.avg_latency_ms), fallbacks: Number(row.fallbacks), pseudonymized: Number(row.pseudonymized)
  }));
  const totals = groups.reduce(
    (acc, row) => ({ calls: acc.calls + row.calls, errors: acc.errors + row.errors, inputTokens: acc.inputTokens + row.inputTokens, outputTokens: acc.outputTokens + row.outputTokens, costUsd: acc.costUsd + row.costUsd }),
    { calls: 0, errors: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 }
  );
  totals.costUsd = Math.round(totals.costUsd * 1e6) / 1e6;
  return { groupBy: input.groupBy, from: input.from ?? null, to: input.to ?? null, groups, totals };
}

// --- Presupuestos ----------------------------------------------------------------

export const budgetInput = z.object({
  scope: z.enum(["org", "room", "agent"]),
  scopeId: z.uuid().nullable().optional(),
  period: z.enum(["day", "month", "total"]).default("month"),
  softLimitUsd: z.number().nonnegative().nullable().optional(),
  hardLimitUsd: z.number().nonnegative().nullable().optional(),
  /** Al superar el tope: caer a modelos locales (o rules) o bloquear la llamada. */
  hardAction: z.enum(["fallback_local", "block"]).default("fallback_local"),
  enabled: z.boolean().default(true)
});
export type BudgetInput = z.infer<typeof budgetInput>;

interface BudgetRow {
  id: string;
  org_id: string;
  scope: "org" | "room" | "agent";
  scope_id: string | null;
  period: "day" | "month" | "total";
  soft_limit_usd: string | null;
  hard_limit_usd: string | null;
  hard_action: "fallback_local" | "block";
  enabled: boolean;
  warned_soft_period: string | null;
  warned_hard_period: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface BudgetDto {
  id: string;
  scope: BudgetRow["scope"];
  scopeId: string | null;
  period: BudgetRow["period"];
  softLimitUsd: number | null;
  hardLimitUsd: number | null;
  hardAction: BudgetRow["hard_action"];
  enabled: boolean;
  spentUsd?: number;
}

const toBudget = (row: BudgetRow): BudgetDto => ({
  id: row.id, scope: row.scope, scopeId: row.scope_id, period: row.period,
  softLimitUsd: row.soft_limit_usd === null ? null : Number(row.soft_limit_usd),
  hardLimitUsd: row.hard_limit_usd === null ? null : Number(row.hard_limit_usd),
  hardAction: row.hard_action, enabled: row.enabled
});

const PERIOD_START = { day: "date_trunc('day', now())", month: "date_trunc('month', now())", total: "'-infinity'::timestamptz" } as const;

function periodKey(period: BudgetRow["period"], now = new Date()): string {
  const iso = now.toISOString();
  return period === "day" ? iso.slice(0, 10) : period === "month" ? iso.slice(0, 7) : "total";
}

async function spentFor(q: Queryable, row: Pick<BudgetRow, "org_id" | "scope" | "scope_id" | "period">): Promise<number> {
  const column = row.scope === "room" ? "room_id" : row.scope === "agent" ? "agent_id" : null;
  const [sum] = await q.query<{ spent: string }>(
    `SELECT coalesce(sum(cost_usd), 0) AS spent FROM llm_usage
      WHERE org_id = $1 AND created_at >= ${PERIOD_START[row.period]} ${column ? `AND ${column} = $2` : ""}`,
    column ? [row.org_id, row.scope_id] : [row.org_id]
  );
  return Number(sum?.spent ?? 0);
}

async function checkScope(q: Queryable, orgId: string, input: BudgetInput) {
  if (input.scope === "org") return null;
  if (!input.scopeId) throw badRequest("scope_id_required", "Indicá la sala o el agente del presupuesto.");
  const table = input.scope === "room" ? "room" : "agent";
  const [row] = await q.query(`SELECT id FROM ${table} WHERE id = $1 AND org_id = $2`, [input.scopeId, orgId]);
  if (!row) throw notFound(input.scope === "room" ? "No encontramos esa sala." : "No encontramos ese agente.");
  return input.scopeId;
}

export async function listBudgets(q: Queryable, actor: Actor): Promise<BudgetDto[]> {
  await requireOrgAdmin(q, actor);
  const rows = await q.query<BudgetRow>("SELECT * FROM llm_budget WHERE org_id = $1 ORDER BY created_at", [actor.orgId]);
  return Promise.all(rows.map(async (row) => ({ ...toBudget(row), spentUsd: await spentFor(q, row) })));
}

export async function createBudget(q: Queryable, actor: Actor, input: BudgetInput): Promise<BudgetDto> {
  await requireOrgAdmin(q, actor);
  const scopeId = await checkScope(q, actor.orgId, input);
  const [duplicate] = await q.query(
    "SELECT id FROM llm_budget WHERE org_id = $1 AND scope = $2 AND scope_id IS NOT DISTINCT FROM $3 AND period = $4",
    [actor.orgId, input.scope, scopeId, input.period]
  );
  if (duplicate) throw conflict("budget_exists", "Ya hay un presupuesto para ese alcance y período.");
  const [row] = await q.query<BudgetRow>(
    `INSERT INTO llm_budget (id, org_id, scope, scope_id, period, soft_limit_usd, hard_limit_usd, hard_action, enabled, created_by_type, created_by_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING *`,
    [newId(), actor.orgId, input.scope, scopeId, input.period, input.softLimitUsd ?? null, input.hardLimitUsd ?? null, input.hardAction,
      input.enabled, actor.principal.type, actor.principal.id]
  );
  return toBudget(row!);
}

export async function updateBudget(q: Queryable, actor: Actor, id: string, input: Partial<BudgetInput>): Promise<BudgetDto> {
  await requireOrgAdmin(q, actor);
  const [current] = await q.query<BudgetRow>("SELECT * FROM llm_budget WHERE org_id = $1 AND id = $2", [actor.orgId, id]);
  if (!current) throw notFound("No encontramos ese presupuesto.");
  const [row] = await q.query<BudgetRow>(
    `UPDATE llm_budget SET soft_limit_usd = $3, hard_limit_usd = $4, hard_action = $5, enabled = $6,
            warned_soft_period = NULL, warned_hard_period = NULL, updated_at = now()
      WHERE org_id = $1 AND id = $2 RETURNING *`,
    [actor.orgId, id,
      input.softLimitUsd === undefined ? current.soft_limit_usd : input.softLimitUsd,
      input.hardLimitUsd === undefined ? current.hard_limit_usd : input.hardLimitUsd,
      input.hardAction ?? current.hard_action, input.enabled ?? current.enabled]
  );
  return toBudget(row!);
}

export async function deleteBudget(q: Queryable, actor: Actor, id: string): Promise<void> {
  await requireOrgAdmin(q, actor);
  const rows = await q.query("DELETE FROM llm_budget WHERE org_id = $1 AND id = $2 RETURNING id", [actor.orgId, id]);
  if (!rows.length) throw notFound("No encontramos ese presupuesto.");
}

export interface BudgetState {
  /** Algún tope duro superado: sólo se permiten candidatos gratuitos (locales / rules). */
  hard: BudgetDto | null;
  /** Bloquear en vez de caer a local. */
  block: boolean;
  soft: BudgetDto[];
}

/**
 * Estado de los presupuestos que aplican a una llamada (organización, sala, agente).
 * Emite llm.budget_warning / llm.budget_exceeded una sola vez por período.
 */
export async function budgetState(db: Db, scope: { orgId: string; roomId?: string | null; agentId?: string | null }): Promise<BudgetState> {
  const rows = await db.query<BudgetRow>(
    `SELECT * FROM llm_budget WHERE org_id = $1 AND enabled
        AND (scope = 'org' OR (scope = 'room' AND scope_id = $2) OR (scope = 'agent' AND scope_id = $3))`,
    [scope.orgId, scope.roomId ?? null, scope.agentId ?? null]
  );
  const state: BudgetState = { hard: null, block: false, soft: [] };
  for (const row of rows) {
    const spent = await spentFor(db, row);
    const budget = { ...toBudget(row), spentUsd: spent };
    const key = periodKey(row.period);
    if (budget.hardLimitUsd !== null && spent >= budget.hardLimitUsd) {
      if (!state.hard || budget.hardAction === "block") state.hard = budget;
      if (budget.hardAction === "block") state.block = true;
      if (row.warned_hard_period !== key) await notify(db, row, budget, key, "hard", scope.roomId ?? null);
    } else if (budget.softLimitUsd !== null && spent >= budget.softLimitUsd) {
      state.soft.push(budget);
      if (row.warned_soft_period !== key) await notify(db, row, budget, key, "soft", scope.roomId ?? null);
    }
  }
  return state;
}

async function notify(db: Db, row: BudgetRow, budget: BudgetDto, key: string, level: "soft" | "hard", roomId: string | null) {
  await db.tx(async (q) => {
    const column = level === "soft" ? "warned_soft_period" : "warned_hard_period";
    const claimed = await q.query(
      `UPDATE llm_budget SET ${column} = $2 WHERE id = $1 AND ${column} IS DISTINCT FROM $2 RETURNING id`, [row.id, key]
    );
    if (!claimed.length) return;
    const where = row.scope === "room" ? row.scope_id : roomId;
    await emit(q, {
      orgId: row.org_id,
      roomId: row.scope === "org" ? null : row.scope === "room" ? where : null,
      type: level === "soft" ? LLM_EVENTS.budgetWarning : LLM_EVENTS.budgetExceeded,
      payload: {
        budget,
        message: level === "soft"
          ? `Se superó el aviso de presupuesto de modelos (${budget.spentUsd?.toFixed(2)} / ${budget.softLimitUsd} USD).`
          : budget.hardAction === "block"
            ? `Se alcanzó el tope de presupuesto de modelos (${budget.hardLimitUsd} USD): se bloquean las llamadas pagas.`
            : `Se alcanzó el tope de presupuesto de modelos (${budget.hardLimitUsd} USD): se usan modelos locales.`
      },
      actor: { type: "system", id: null }
    });
  });
}
