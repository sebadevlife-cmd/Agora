import type { RoomRole } from "../../lib/access.ts";
import { isUuid, type Db, type Queryable } from "../../lib/db.ts";
import { badRequest, forbidden } from "../../lib/errors.ts";
import { newId } from "../../lib/ids.ts";
import { emit } from "../../lib/outbox.ts";
import type { Actor, Principal } from "../../lib/principal.ts";
import { getTool, listTools } from "../tools/registry.ts";
import type { ApprovalRow } from "../tools/service.ts";
import { capabilitiesFor, capabilityCatalog, capabilityMatch, CAPABILITY_PATTERN } from "./capabilities.ts";

export const subjectTypes = ["any", "org_role", "room_role", "approver_role", "user", "agent"] as const;
export type SubjectType = (typeof subjectTypes)[number];

/** Más alto = más específico. A igual especificidad, deny gana. */
const subjectRank: Record<SubjectType, number> = { any: 0, org_role: 1, room_role: 2, approver_role: 3, user: 4, agent: 4 };

interface GrantRow {
  id: string;
  room_id: string | null;
  subject_type: SubjectType;
  subject_id: string;
  capability: string;
  effect: "allow" | "deny";
  created_at: Date;
}

export interface GrantDto {
  id: string;
  roomId: string | null;
  subjectType: SubjectType;
  subjectId: string;
  capability: string;
  effect: "allow" | "deny";
}

const toGrantDto = (row: GrantRow): GrantDto => ({
  id: row.id, roomId: row.room_id, subjectType: row.subject_type, subjectId: row.subject_id, capability: row.capability, effect: row.effect
});

interface PolicyRow {
  id: string;
  target: string;
  require_approval: boolean;
  approver_role: string | null;
  min_approvals: number;
}

export interface ApprovalPolicyDto {
  target: string;
  requireApproval: boolean;
  approverRole: string | null;
  minApprovals: number;
}

const toPolicyDto = (row: PolicyRow): ApprovalPolicyDto => ({
  target: row.target, requireApproval: row.require_approval, approverRole: row.approver_role, minApprovals: row.min_approvals
});

export interface SubjectContext {
  orgId: string;
  roomId: string | null;
  principal: Principal;
  roomRole: RoomRole | null;
  orgRole: "admin" | "member" | null;
  approverRoles: string[];
}

export async function subjectContext(q: Queryable, orgId: string, principal: Principal, roomId: string | null, roomRole: RoomRole | null): Promise<SubjectContext> {
  let orgRole: SubjectContext["orgRole"] = null;
  let approverRoles: string[] = [];
  if (principal.type === "human") {
    const [user] = await q.query<{ org_role: "admin" | "member" }>("SELECT org_role FROM app_user WHERE id = $1 AND org_id = $2", [principal.id, orgId]);
    orgRole = user?.org_role ?? null;
    approverRoles = (await q.query<{ role: string }>("SELECT role FROM org_member_role WHERE org_id = $1 AND user_id = $2", [orgId, principal.id]))
      .map((row) => row.role);
  }
  return { orgId, roomId, principal, roomRole, orgRole, approverRoles };
}

function subjectMatches(row: GrantRow, ctx: SubjectContext): boolean {
  switch (row.subject_type) {
    case "any": return true;
    case "org_role": return ctx.orgRole !== null && row.subject_id === ctx.orgRole;
    case "room_role": return ctx.roomRole !== null && row.subject_id === ctx.roomRole;
    case "approver_role": return ctx.approverRoles.includes(row.subject_id);
    case "user": return ctx.principal.type === "human" && row.subject_id === ctx.principal.id;
    case "agent": return ctx.principal.type === "agent" && row.subject_id === ctx.principal.id;
  }
}

export interface Evaluation {
  capability: string;
  allowed: boolean;
  /** La regla que decidió; null = sin reglas (permitido por defecto). */
  rule: GrantDto | null;
}

async function grantsFor(q: Queryable, orgId: string, roomId: string | null): Promise<GrantRow[]> {
  return q.query<GrantRow>(
    "SELECT * FROM permission_grant WHERE org_id = $1 AND (room_id IS NULL OR room_id = $2)",
    [orgId, roomId]
  );
}

/**
 * Evalúa la matriz: gana la regla más específica (sujeto, luego alcance de sala, luego
 * capacidad exacta sobre comodín); a igual especificidad, deny. Sin reglas: permitido,
 * así la matriz sólo restringe lo que la administración decida restringir.
 */
export function evaluateGrants(grants: GrantRow[], ctx: SubjectContext, capability: string): Evaluation {
  let best: { row: GrantRow; score: number } | null = null;
  for (const row of grants) {
    const capScore = capabilityMatch(row.capability, capability);
    if (capScore < 0 || !subjectMatches(row, ctx)) continue;
    const score = subjectRank[row.subject_type] * 100 + (row.room_id ? 10 : 0) + capScore;
    if (!best || score > best.score || (score === best.score && row.effect === "deny")) best = { row, score };
  }
  return { capability, allowed: best ? best.row.effect === "allow" : true, rule: best ? toGrantDto(best.row) : null };
}

export async function evaluate(q: Queryable, ctx: SubjectContext, capabilities: string[]): Promise<Evaluation[]> {
  const grants = await grantsFor(q, ctx.orgId, ctx.roomId);
  return capabilities.map((capability) => evaluateGrants(grants, ctx, capability));
}

/** Política de aprobación aplicable a una tool: por id de tool o por alguna de sus capacidades. */
export async function approvalPolicyFor(q: Queryable, orgId: string, toolId: string): Promise<ApprovalPolicyDto | null> {
  const tool = getTool(toolId);
  const targets = [toolId, ...(tool ? capabilitiesFor(tool) : [])];
  const rows = await q.query<PolicyRow>("SELECT * FROM approval_policy WHERE org_id = $1 AND target = ANY($2::text[])", [orgId, targets]);
  if (!rows.length) return null;
  // La más exigente: más aprobaciones; ante empate, la que pide rol.
  rows.sort((a, b) => b.min_approvals - a.min_approvals || Number(Boolean(b.approver_role)) - Number(Boolean(a.approver_role)));
  return toPolicyDto(rows[0]!);
}

// --- Compuerta de aprobaciones (N de M y rol requerido) -------------------------

export async function votesFor(q: Queryable, approvalId: string) {
  const rows = await q.query<{ voter_type: "human" | "agent"; voter_id: string; decision: string; reason: string; created_at: Date }>(
    "SELECT * FROM tool_approval_vote WHERE approval_id = $1 ORDER BY created_at",
    [approvalId]
  );
  return rows.map((row) => ({
    voter: { type: row.voter_type, id: row.voter_id }, decision: row.decision, reason: row.reason, createdAt: new Date(row.created_at).toISOString()
  }));
}

export async function approvalGate(q: Queryable, approval: ApprovalRow, actor: Actor, decision: "approved" | "rejected", reason: string): Promise<"decide" | "pending"> {
  const policy = await approvalPolicyFor(q, approval.org_id, approval.tool_id);
  if (!policy) return "decide";
  if (policy.approverRole) {
    const ctx = await subjectContext(q, actor.orgId, actor.principal, approval.room_id, null);
    const holds = policy.approverRole === "admin" ? ctx.orgRole === "admin" : ctx.approverRoles.includes(policy.approverRole);
    if (!holds) throw forbidden(`Esta aprobación la decide alguien con el rol «${policy.approverRole}».`);
  }
  await q.query(
    `INSERT INTO tool_approval_vote (approval_id, voter_type, voter_id, decision, reason) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (approval_id, voter_type, voter_id) DO UPDATE SET decision = EXCLUDED.decision, reason = EXCLUDED.reason, created_at = now()`,
    [approval.id, actor.principal.type, actor.principal.id, decision, reason.slice(0, 500)]
  );
  if (decision === "rejected" || policy.minApprovals <= 1) return "decide";
  const [count] = await q.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM tool_approval_vote WHERE approval_id = $1 AND decision = 'approved'",
    [approval.id]
  );
  if ((count?.n ?? 0) >= policy.minApprovals) return "decide";
  await emit(q, {
    orgId: approval.org_id, roomId: approval.room_id, type: "tool.approval_vote_recorded",
    payload: { approvalId: approval.id, toolId: approval.tool_id, approvals: count?.n ?? 0, required: policy.minApprovals },
    actor: actor.principal
  });
  return "pending";
}

// --- Administración ---------------------------------------------------------------

export async function requireOrgAdmin(q: Queryable, actor: Actor): Promise<void> {
  if (actor.principal.type !== "human") throw forbidden();
  const [row] = await q.query<{ org_role: string }>(
    "SELECT org_role FROM app_user WHERE id = $1 AND org_id = $2 AND disabled_at IS NULL",
    [actor.principal.id, actor.orgId]
  );
  if (row?.org_role !== "admin") throw forbidden("Sólo la administración de la organización puede ver o cambiar los permisos.");
}

export async function getMatrix(q: Queryable, actor: Actor) {
  await requireOrgAdmin(q, actor);
  const grants = await q.query<GrantRow>("SELECT * FROM permission_grant WHERE org_id = $1 ORDER BY capability, subject_type, subject_id", [actor.orgId]);
  const policies = await q.query<PolicyRow>("SELECT * FROM approval_policy WHERE org_id = $1 ORDER BY target", [actor.orgId]);
  const roles = await q.query<{ user_id: string; role: string }>("SELECT user_id, role FROM org_member_role WHERE org_id = $1 ORDER BY role, user_id", [actor.orgId]);
  return {
    capabilities: capabilityCatalog(),
    tools: listTools().map((tool) => ({ id: tool.id, name: tool.name, risk: tool.risk, capabilities: capabilitiesFor(tool) })),
    grants: grants.map(toGrantDto),
    approvalPolicies: policies.map(toPolicyDto),
    approverRoles: roles.map((row) => ({ userId: row.user_id, role: row.role }))
  };
}

export interface MatrixInput {
  grants?: Array<{ roomId?: string | null; subjectType: SubjectType; subjectId?: string; capability: string; effect: "allow" | "deny" }>;
  approvalPolicies?: Array<{ target: string; requireApproval?: boolean; approverRole?: string | null; minApprovals?: number }>;
  approverRoles?: Array<{ userId: string; role: string }>;
}

/** Reemplaza las secciones enviadas (las omitidas quedan igual). */
export async function putMatrix(db: Db, actor: Actor, input: MatrixInput) {
  await db.tx(async (q) => {
    await requireOrgAdmin(q, actor);
    if (input.grants) {
      for (const grant of input.grants) {
        if (!CAPABILITY_PATTERN.test(grant.capability)) throw badRequest("invalid_capability", `La capacidad «${grant.capability}» no es válida.`);
        if (grant.roomId && !isUuid(grant.roomId)) throw badRequest("invalid_room", "La sala de la regla no es válida.");
        if ((grant.subjectType === "user" || grant.subjectType === "agent") && !isUuid(grant.subjectId)) {
          throw badRequest("invalid_subject", "Indicá el id de la persona o el agente.");
        }
      }
      await q.query("DELETE FROM permission_grant WHERE org_id = $1", [actor.orgId]);
      for (const grant of input.grants) {
        if (grant.roomId) {
          const [room] = await q.query("SELECT 1 FROM room WHERE id = $1 AND org_id = $2", [grant.roomId, actor.orgId]);
          if (!room) throw badRequest("invalid_room", "La sala de la regla no es de la organización.");
        }
        await q.query(
          `INSERT INTO permission_grant (id, org_id, room_id, subject_type, subject_id, capability, effect, created_by_type, created_by_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
           ON CONFLICT DO NOTHING`,
          [newId(), actor.orgId, grant.roomId ?? null, grant.subjectType, grant.subjectType === "any" ? "*" : grant.subjectId ?? "*",
            grant.capability, grant.effect, actor.principal.type, actor.principal.id]
        );
      }
    }
    if (input.approvalPolicies) {
      await q.query("DELETE FROM approval_policy WHERE org_id = $1", [actor.orgId]);
      for (const policy of input.approvalPolicies) {
        await q.query(
          `INSERT INTO approval_policy (id, org_id, target, require_approval, approver_role, min_approvals) VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT (org_id, target) DO UPDATE SET require_approval = EXCLUDED.require_approval,
             approver_role = EXCLUDED.approver_role, min_approvals = EXCLUDED.min_approvals`,
          [newId(), actor.orgId, policy.target, policy.requireApproval ?? true, policy.approverRole ?? null, policy.minApprovals ?? 1]
        );
      }
    }
    if (input.approverRoles) {
      await q.query("DELETE FROM org_member_role WHERE org_id = $1", [actor.orgId]);
      for (const item of input.approverRoles) {
        const [user] = isUuid(item.userId) ? await q.query("SELECT 1 FROM app_user WHERE id = $1 AND org_id = $2", [item.userId, actor.orgId]) : [];
        if (!user) throw badRequest("invalid_user", "Esa persona no es de la organización.");
        await q.query("INSERT INTO org_member_role (org_id, user_id, role) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [actor.orgId, item.userId, item.role]);
      }
    }
    await emit(q, { orgId: actor.orgId, roomId: null, type: "permissions.updated", payload: { sections: Object.keys(input) }, actor: actor.principal });
  });
  return getMatrix(db, actor);
}

// --- Auditoría ----------------------------------------------------------------------

export interface AuditFilters {
  roomId?: string;
  toolId?: string;
  actorType?: "human" | "agent";
  actorId?: string;
  status?: string;
  from?: Date;
  to?: Date;
  before?: string;
  limit: number;
}

export interface AuditEntry {
  id: string;
  createdAt: string;
  roomId: string | null;
  roomName: string | null;
  actor: Principal;
  actorName: string | null;
  toolId: string;
  status: string;
  errorCode: string | null;
  argsHash: string;
  artifactId: string | null;
  revisionId: string | null;
  jobId: string | null;
  stepKey: string | null;
}

export async function queryAudit(q: Queryable, actor: Actor, filters: AuditFilters): Promise<{ entries: AuditEntry[]; nextCursor: string | null }> {
  await requireOrgAdmin(q, actor);
  const rows = await q.query<Record<string, any>>(
    `SELECT t.*, r.name AS room_name, coalesce(u.name, a.name) AS actor_name
       FROM tool_audit t
       LEFT JOIN room r ON r.id = t.room_id
       LEFT JOIN app_user u ON t.actor_type = 'human' AND u.id = t.actor_id
       LEFT JOIN agent a ON t.actor_type = 'agent' AND a.id = t.actor_id
      WHERE t.org_id = $1
        AND ($2::uuid IS NULL OR t.room_id = $2)
        AND ($3::text IS NULL OR t.tool_id = $3 OR t.tool_id LIKE $3 || '.%')
        AND ($4::text IS NULL OR t.actor_type = $4)
        AND ($5::uuid IS NULL OR t.actor_id = $5)
        AND ($6::text IS NULL OR t.status = $6)
        AND ($7::timestamptz IS NULL OR t.created_at >= $7)
        AND ($8::timestamptz IS NULL OR t.created_at < $8)
        AND ($9::timestamptz IS NULL OR t.created_at < $9)
      ORDER BY t.created_at DESC, t.id DESC
      LIMIT $10`,
    [actor.orgId, filters.roomId ?? null, filters.toolId ?? null, filters.actorType ?? null, filters.actorId ?? null, filters.status ?? null,
      filters.from ?? null, filters.to ?? null, filters.before ?? null, filters.limit + 1]
  );
  const page = rows.slice(0, filters.limit);
  const entries = page.map((row) => ({
    id: row.id,
    createdAt: new Date(row.created_at).toISOString(),
    roomId: row.room_id,
    roomName: row.room_name ?? null,
    actor: { type: row.actor_type, id: row.actor_id },
    actorName: row.actor_name ?? null,
    toolId: row.tool_id,
    status: row.status,
    errorCode: row.error_code,
    argsHash: row.args_hash,
    artifactId: row.artifact_id,
    revisionId: row.revision_id,
    jobId: row.job_id,
    stepKey: row.step_key
  }));
  return { entries, nextCursor: rows.length > filters.limit ? entries.at(-1)!.createdAt : null };
}

const csvCell = (value: unknown) => {
  const text = value === null || value === undefined ? "" : String(value);
  // Evita inyección de fórmulas al abrir el CSV en una planilla.
  const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return /[",\n\r;]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

export function auditCsv(entries: AuditEntry[]): string {
  const header = ["fecha", "sala", "sala_id", "actor_tipo", "actor", "actor_id", "herramienta", "estado", "codigo_error", "hash_args", "pieza_id", "revision_id", "trabajo_id", "paso"];
  const lines = entries.map((e) => [e.createdAt, e.roomName, e.roomId, e.actor.type, e.actorName, e.actor.id, e.toolId, e.status, e.errorCode,
    e.argsHash, e.artifactId, e.revisionId, e.jobId, e.stepKey].map(csvCell).join(","));
  return "\uFEFF" + [header.join(","), ...lines].join("\r\n") + "\r\n";
}
