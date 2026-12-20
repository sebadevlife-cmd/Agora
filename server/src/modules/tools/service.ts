import { createHash } from "node:crypto";
import { canDo, requireRoomAccess, type RoomRole } from "../../lib/access.ts";
import { isUuid, json, type Db, type Queryable } from "../../lib/db.ts";
import { AppError, conflict, forbidden, notFound } from "../../lib/errors.ts";
import { newId } from "../../lib/ids.ts";
import { emit } from "../../lib/outbox.ts";
import type { Actor, Principal } from "../../lib/principal.ts";
import { JobWait, resumeTx, txDb, type JobContext } from "../jobs/queue.ts";
import type { Runtime } from "../jobs/runtime.ts";
import { vaultOf } from "../vault/module.ts";
import { ToolEvents } from "./events.ts";
import { defaultEnabled, defaultRequiresApproval, getTool, listTools, type ToolDefinition, type ToolOutput, type ToolRisk } from "./registry.ts";

// --- Configuración por sala ---------------------------------------------------

interface SettingRow {
  room_id: string;
  tool_id: string;
  enabled: boolean | null;
  requires_approval: boolean | null;
  config: Record<string, unknown>;
}

export interface RoomToolDto {
  id: string;
  name: string;
  description: string;
  category: string;
  risk: ToolRisk;
  enabled: boolean;
  requiresApproval: boolean;
  config: Record<string, unknown>;
  /** true si la sala cambió algo respecto de los valores por defecto. */
  customized: boolean;
}

export async function settingsFor(q: Queryable, roomId: string): Promise<Map<string, SettingRow>> {
  const rows = await q.query<SettingRow>("SELECT * FROM room_tool_setting WHERE room_id = $1", [roomId]);
  return new Map(rows.map((row) => [row.tool_id, row]));
}

export function toRoomTool(tool: ToolDefinition<any>, setting: SettingRow | undefined): RoomToolDto {
  return {
    id: tool.id,
    name: tool.name,
    description: tool.description,
    category: tool.category,
    risk: tool.risk,
    enabled: setting?.enabled ?? defaultEnabled(tool),
    requiresApproval: setting?.requires_approval ?? defaultRequiresApproval(tool),
    config: setting?.config ?? {},
    customized: Boolean(setting)
  };
}

export async function listRoomTools(q: Queryable, actor: Actor, roomId: string): Promise<RoomToolDto[]> {
  const { room } = await requireRoomAccess(q, actor, roomId);
  const settings = await settingsFor(q, room.id);
  return listTools().map((tool) => toRoomTool(tool, settings.get(tool.id)));
}

export interface UpdateToolInput {
  enabled?: boolean;
  requiresApproval?: boolean;
  config?: Record<string, unknown>;
}

/** Sólo una persona con rol owner cambia las tools de la sala. */
export async function updateRoomTool(db: Db, actor: Actor, roomId: string, toolId: string, input: UpdateToolInput) {
  const tool = getTool(toolId);
  if (!tool) throw notFound("No encontramos esa herramienta.");
  return db.tx(async (q) => {
    const { room } = await requireRoomAccess(q, actor, roomId, "manage");
    if (actor.principal.type !== "human") throw forbidden("Sólo una persona puede configurar herramientas.");
    const [row] = await q.query<SettingRow>(
      `INSERT INTO room_tool_setting (room_id, tool_id, enabled, requires_approval, config, updated_by_type, updated_by_id)
       VALUES ($1, $2, $3, $4, coalesce($5::jsonb, '{}'::jsonb), $6, $7)
       ON CONFLICT (room_id, tool_id) DO UPDATE SET
         enabled = CASE WHEN $8 THEN EXCLUDED.enabled ELSE room_tool_setting.enabled END,
         requires_approval = CASE WHEN $9 THEN EXCLUDED.requires_approval ELSE room_tool_setting.requires_approval END,
         config = CASE WHEN $5::jsonb IS NULL THEN room_tool_setting.config ELSE EXCLUDED.config END,
         updated_by_type = EXCLUDED.updated_by_type, updated_by_id = EXCLUDED.updated_by_id, updated_at = now()
       RETURNING *`,
      [room.id, tool.id, input.enabled ?? null, input.requiresApproval ?? null, input.config ? json(input.config) : null,
        actor.principal.type, actor.principal.id, input.enabled !== undefined, input.requiresApproval !== undefined]
    );
    const dto = toRoomTool(tool, row);
    await emit(q, { orgId: actor.orgId, roomId: room.id, type: ToolEvents.settingUpdated, payload: { tool: dto }, actor: actor.principal });
    return dto;
  });
}

/** Tools que el actor puede usar en la sala (para ofrecérselas al modelo). */
export async function usableTools(q: Queryable, roomId: string, role: RoomRole, agentToolIds: readonly string[] | null) {
  const settings = await settingsFor(q, roomId);
  return listTools()
    .map((tool) => ({ tool, setting: toRoomTool(tool, settings.get(tool.id)) }))
    .filter(({ tool, setting }) =>
      setting.enabled && (!agentToolIds || agentToolIds.includes(tool.id)) && (tool.risk === "read" || canDo(role, "write")));
}

// --- Auditoría --------------------------------------------------------------

type AuditStatus = "ok" | "error" | "denied" | "pending_approval" | "rejected";

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value as object).sort().map((key) => [key, canonical((value as Record<string, unknown>)[key])]));
  }
  return value;
}

export const hashArgs = (args: unknown): string =>
  createHash("sha256").update(JSON.stringify(canonical(args ?? null))).digest("hex");

interface AuditInput {
  orgId: string;
  roomId: string | null;
  actor: Principal;
  toolId: string;
  argsHash: string;
  status: AuditStatus;
  errorCode?: string | null;
  artifactId?: string | null;
  revisionId?: string | null;
  jobId?: string | null;
  stepKey?: string | null;
}

async function audit(q: Queryable, entry: AuditInput) {
  await q.query(
    `INSERT INTO tool_audit (id, org_id, room_id, actor_type, actor_id, tool_id, artifact_id, revision_id, args_hash, status, error_code, job_id, step_key)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
    [newId(), entry.orgId, entry.roomId, entry.actor.type, entry.actor.id, entry.toolId,
      isUuid(entry.artifactId) ? entry.artifactId : null, isUuid(entry.revisionId) ? entry.revisionId : null,
      entry.argsHash, entry.status, entry.errorCode ?? null, entry.jobId ?? null, entry.stepKey ?? null]
  );
}

// --- Aprobaciones -----------------------------------------------------------

export interface ApprovalRow {
  id: string;
  org_id: string;
  room_id: string;
  tool_id: string;
  requested_by_type: "human" | "agent";
  requested_by_id: string;
  args: unknown;
  args_hash: string;
  job_id: string;
  step_key: string;
  status: "pending" | "approved" | "rejected" | "expired";
  reason: string;
  decided_by_type: "human" | "agent" | null;
  decided_by_id: string | null;
  decided_at: Date | null;
  created_at: Date;
}

export interface ApprovalDto {
  id: string;
  roomId: string;
  toolId: string;
  toolName: string;
  risk: ToolRisk | null;
  requestedBy: Principal;
  args: unknown;
  jobId: string;
  status: ApprovalRow["status"];
  reason: string;
  decidedBy: Principal | null;
  decidedAt: string | null;
  createdAt: string;
}

export const toApprovalDto = (row: ApprovalRow): ApprovalDto => {
  const tool = getTool(row.tool_id);
  return {
    id: row.id,
    roomId: row.room_id,
    toolId: row.tool_id,
    toolName: tool?.name ?? row.tool_id,
    risk: tool?.risk ?? null,
    requestedBy: { type: row.requested_by_type, id: row.requested_by_id },
    args: row.args,
    jobId: row.job_id,
    status: row.status,
    reason: row.reason,
    decidedBy: row.decided_by_type && row.decided_by_id ? { type: row.decided_by_type, id: row.decided_by_id } : null,
    decidedAt: row.decided_at ? new Date(row.decided_at).toISOString() : null,
    createdAt: new Date(row.created_at).toISOString()
  };
};

/** El trabajo espera una aprobación humana. */
export class ApprovalPending extends JobWait {
  constructor(readonly approvalId: string, toolId: string) {
    super("Esperando aprobación", { approvalId, toolId }, async (q) => {
      const [row] = await q.query<{ status: string }>("SELECT status FROM tool_approval WHERE id = $1 FOR UPDATE", [approvalId]);
      return row?.status === "pending";
    });
  }
}

type ApprovalHook = (q: Queryable, approval: ApprovalRow, actor: Actor) => Promise<void>;
const approvalHooks: ApprovalHook[] = [];

/**
 * Compuerta previa a decidir una aprobación (p. ej. permisos: rol aprobador, N de M).
 * "pending" registra el voto sin cerrar la solicitud; puede lanzar forbidden.
 */
export type ApprovalGate = (q: Queryable, approval: ApprovalRow, actor: Actor, decision: "approved" | "rejected", reason: string) => Promise<"decide" | "pending">;
const approvalGates: ApprovalGate[] = [];

export function registerApprovalGate(gate: ApprovalGate): void {
  approvalGates.push(gate);
}

export interface ToolPolicyInput {
  /** Untrusted, before schema validation. Policies must validate any fields they inspect. */
  args: unknown;
  db: Db;
  actor: Actor;
  roomId: string;
  role: RoomRole;
  tool: ToolDefinition<any>;
  requiresApproval: boolean;
}

/** deny corta la ejecución; requireApproval la frena; skipApproval la deja seguir (un argumento askApproval puede volver a frenarla). */
export type ToolPolicyDecision = { deny: { code: string; message: string } } | { requireApproval: true } | { skipApproval: true } | null;
export type ToolPolicy = (input: ToolPolicyInput) => Promise<ToolPolicyDecision>;
const toolPolicies: ToolPolicy[] = [];

/** Políticas adicionales sobre la membresía y la habilitación (p. ej. la matriz de permisos). */
export function registerToolPolicy(policy: ToolPolicy): void {
  toolPolicies.push(policy);
}

/** Los módulos (p. ej. workflows) reaccionan a una decisión dentro de la misma transacción. */
export function onApprovalDecided(hook: ApprovalHook): void {
  approvalHooks.push(hook);
}

export async function listApprovals(q: Queryable, actor: Actor, roomId: string, status?: ApprovalRow["status"]) {
  const { room } = await requireRoomAccess(q, actor, roomId);
  const rows = await q.query<ApprovalRow>(
    `SELECT * FROM tool_approval WHERE room_id = $1 AND ($2::text IS NULL OR status = $2)
      ORDER BY created_at DESC LIMIT 100`,
    [room.id, status ?? null]
  );
  return rows.map(toApprovalDto);
}

/** Decide una aprobación (persona owner/editor) y reanuda el trabajo que la esperaba. */
export async function decideApprovalTx(
  q: Queryable,
  actor: Actor,
  roomId: string,
  approvalId: string,
  decision: "approved" | "rejected",
  reason = ""
): Promise<ApprovalDto> {
  const { room } = await requireRoomAccess(q, actor, roomId, "write");
  if (actor.principal.type !== "human") throw forbidden("Sólo una persona puede aprobar o rechazar.");
  if (!isUuid(approvalId)) throw notFound("No encontramos esa solicitud de aprobación.");
  const [current] = await q.query<ApprovalRow>(
    "SELECT * FROM tool_approval WHERE id = $1 AND room_id = $2 FOR UPDATE",
    [approvalId, room.id]
  );
  if (!current) throw notFound("No encontramos esa solicitud de aprobación.");
  if (current.status !== "pending") {
    if (current.status === decision) return toApprovalDto(current);
    throw conflict("approval_already_decided", "Esa solicitud ya fue decidida.");
  }
  for (const gate of approvalGates) {
    if ((await gate(q, current, actor, decision, reason)) === "pending") return toApprovalDto(current);
  }
  const [row] = await q.query<ApprovalRow>(
    `UPDATE tool_approval SET status = $2, reason = $3, decided_by_type = $4, decided_by_id = $5, decided_at = now()
      WHERE id = $1 RETURNING *`,
    [current.id, decision, reason.slice(0, 500), actor.principal.type, actor.principal.id]
  );
  await resumeTx(q, row!.job_id);
  for (const hook of approvalHooks) await hook(q, row!, actor);
  const dto = toApprovalDto(row!);
  await emit(q, { orgId: actor.orgId, roomId: room.id, type: ToolEvents.approvalDecided, payload: { approval: dto }, actor: actor.principal });
  return dto;
}

export async function decideApproval(db: Db, actor: Actor, roomId: string, approvalId: string, decision: "approved" | "rejected", reason = "") {
  return db.tx((q) => decideApprovalTx(q, actor, roomId, approvalId, decision, reason));
}

/** Una aprobación sin decisión durante 24 horas vence y libera el trabajo que la esperaba. */
export async function expireOverdueApprovals(db: Db, now = new Date()): Promise<number> {
  const due = await db.query<{ id: string }>(
    "SELECT id FROM tool_approval WHERE status = 'pending' AND expires_at <= $1 ORDER BY expires_at LIMIT 50",
    [now]
  );
  let expired = 0;
  for (const item of due) {
    await db.tx(async (q) => {
      const [row] = await q.query<ApprovalRow>(
        `UPDATE tool_approval
            SET status = 'expired', reason = 'Venció sin decisión humana.', decided_at = now()
          WHERE id = $1 AND status = 'pending' RETURNING *`,
        [item.id]
      );
      if (!row) return;
      await resumeTx(q, row.job_id);
      expired += 1;
      const dto = toApprovalDto(row);
      await emit(q, { orgId: row.org_id, roomId: row.room_id, type: ToolEvents.approvalDecided, payload: { approval: dto }, actor: { type: "human", id: row.requested_by_id } });
    });
  }
  return expired;
}

// --- Ejecución --------------------------------------------------------------

export type ToolResult =
  | { ok: true; data: unknown; artifactId: string | null; revisionId: string | null; summary: string }
  | { ok: false; error: { code: string; message: string } };

export interface ExecuteToolInput {
  toolId: string;
  args: unknown;
  actor: Actor;
  roomId: string;
  /** Contexto del trabajo: hace la ejecución idempotente por paso y habilita aprobaciones. */
  job?: JobContext | null;
  stepKey?: string;
  /** Configuración efectiva del agente (toolIds asignadas, conocimiento...). */
  agentConfig?: (Record<string, unknown> & { toolIds?: string[] }) | null;
}

const REDACTED = "⟦SECRETO⟧";

function scrub<T>(value: T, secrets: readonly string[]): T {
  if (!secrets.length || value === undefined) return value;
  let text = JSON.stringify(value);
  for (const secret of secrets) {
    if (!secret) continue;
    text = text.split(JSON.stringify(secret).slice(1, -1)).join(REDACTED);
  }
  return JSON.parse(text) as T;
}

/**
 * Única puerta para ejecutar una tool: membresía y rol del actor, habilitación en la
 * sala, asignación al agente, política de riesgo y aprobación. Deja auditoría siempre.
 * Con job, el resultado se confirma por paso: un reintento no repite el efecto.
 */
export async function executeTool(runtime: Runtime, input: ExecuteToolInput): Promise<ToolResult> {
  const { db } = runtime;
  const { actor, roomId, job } = input;
  const stepKey = input.stepKey ?? newId();
  const resultKey = `tool:${stepKey}`;
  if (job) {
    const prior = await job.getStep<ToolResult>(resultKey);
    if (prior) return prior;
  }
  const argsHash = hashArgs(input.args);
  const base = { orgId: actor.orgId, roomId, actor: actor.principal, toolId: input.toolId, argsHash, jobId: job?.job.id ?? null, stepKey };
  const fail = async (status: AuditStatus, code: string, message: string): Promise<ToolResult> => {
    await audit(db, { ...base, status, errorCode: code });
    return { ok: false, error: { code, message } };
  };

  const tool = getTool(input.toolId);
  const { room, role } = await requireRoomAccess(db, actor, roomId);
  base.roomId = room.id;
  if (!tool) return fail("denied", "unknown_tool", `No existe la herramienta ${input.toolId}.`);
  const setting = toRoomTool(tool, (await settingsFor(db, room.id)).get(tool.id));
  if (!setting.enabled) return fail("denied", "tool_disabled", `La herramienta «${tool.name}» está deshabilitada en esta sala.`);
  if (actor.principal.type === "agent" && input.agentConfig?.toolIds && !input.agentConfig.toolIds.includes(tool.id)) {
    return fail("denied", "tool_not_assigned", `La herramienta «${tool.name}» no está asignada a este agente.`);
  }
  if (tool.risk !== "read" && !canDo(role, "write")) {
    return fail("denied", "role_forbidden", "Tu rol en la sala es de lectura: no podés usar herramientas que modifican.");
  }
  if (tool.risk !== "read" && room.archived_at) return fail("denied", "room_archived", "La sala está archivada y no admite cambios.");
  let requiresApproval = setting.requiresApproval;
  for (const policy of toolPolicies) {
    const decision = await policy({ db, actor, roomId: room.id, role, tool, requiresApproval, args: input.args });
    if (decision && "deny" in decision) return fail("denied", decision.deny.code, decision.deny.message);
    if (decision && "skipApproval" in decision) requiresApproval = false;
    if (decision && "requireApproval" in decision) requiresApproval = true;
  }

  if (job?.job.payload.directorId && (tool.risk === "external" || tool.risk === "publish" ||
    /(?:deploy|budget|send_email|send_mail)/i.test(tool.id))) requiresApproval = true;
  const parsed = tool.input.safeParse(input.args);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const field = issue?.path.length ? ` (${issue.path.join(".")})` : "";
    return fail("error", "invalid_args", `Los argumentos de la herramienta no son válidos${field}: ${issue?.message ?? "revisá los datos"}.`);
  }
  if (parsed.data && typeof parsed.data === "object" && (parsed.data as { askApproval?: unknown }).askApproval === true) requiresApproval = true;

  if (requiresApproval) {
    if (!job) return fail("denied", "approval_requires_job", "Esta herramienta requiere aprobación y sólo puede usarse desde un trabajo.");
    const approval = await db.tx(async (q) => {
      const [existing] = await q.query<ApprovalRow>("SELECT * FROM tool_approval WHERE job_id = $1 AND step_key = $2", [job.job.id, stepKey]);
      if (existing) return existing;
      const [row] = await q.query<ApprovalRow>(
        `INSERT INTO tool_approval (id, org_id, room_id, tool_id, requested_by_type, requested_by_id, args, args_hash, job_id, step_key)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10) RETURNING *`,
        [newId(), actor.orgId, room.id, tool.id, actor.principal.type, actor.principal.id, json(parsed.data ?? null), argsHash, job.job.id, stepKey]
      );
      await audit(q, { ...base, status: "pending_approval" });
      await emit(q, { orgId: actor.orgId, roomId: room.id, type: ToolEvents.approvalRequested, payload: { approval: toApprovalDto(row!) }, actor: actor.principal });
      return row!;
    });
    if (approval.status === "pending") throw new ApprovalPending(approval.id, tool.id);
    if (approval.status === "expired") {
      const result = await fail("rejected", "approval_expired",
        `Venció la aprobación de «${tool.name}» sin decisión humana. Pedí el paso de nuevo o seguí por otro camino.`);
      return job.commitStep(resultKey, async () => result);
    }
    if (approval.status === "rejected") {
      const result = await fail("rejected", "approval_rejected",
        `Rechazaron el uso de «${tool.name}»${approval.reason ? `: ${approval.reason}` : "."}`);
      return job.commitStep(resultKey, async () => result);
    }
    if (approval.tool_id !== tool.id || approval.requested_by_id !== actor.principal.id ||
        approval.requested_by_type !== actor.principal.type || approval.args_hash !== argsHash) {
      return fail("denied", "approval_mismatch", "La acción no coincide con la aprobada.");
    }
  }

  const revealed: string[] = [];
  // null = la tool resuelve el nombre desde su registro (secrets: "registry").
  const allowedSecrets: readonly string[] | null = tool.secrets === "room-config"
    ? (Array.isArray(setting.config.allowedSecrets) ? (setting.config.allowedSecrets as string[]) : [])
    : tool.secrets === "registry" ? null : (tool.secrets ?? []);

  const run = async (ctxDb: Db): Promise<ToolResult> => {
    try {
      const output: ToolOutput = await tool.handler(parsed.data, {
        db: ctxDb,
        actor,
        roomId: room.id,
        role,
        job: job ? { id: job.job.id, stepKey } : null,
        idempotencyKey: job ? `tool:${job.job.id}:${stepKey}` : `tool:${newId()}`,
        config: setting.config,
        agentConfig: input.agentConfig ?? null,
        env: runtime.env,
        secret: async (name) => {
          if (allowedSecrets === null) {
            if (!/^[a-z0-9][a-z0-9_.-]{0,62}$/.test(name)) throw forbidden("La herramienta pidió un secreto con un nombre inválido.");
          } else if (!allowedSecrets.includes(name)) {
            throw forbidden(`La herramienta no tiene acceso al secreto «${name}».`);
          }
          const value = await vaultOf(runtime).reveal(ctxDb, actor.orgId, name);
          revealed.push(value);
          return value;
        }
      });
      const clean = scrub(output, revealed);
      await audit(ctxDb, { ...base, status: "ok", artifactId: clean.artifactId, revisionId: clean.revisionId });
      return { ok: true, data: clean.data ?? null, artifactId: clean.artifactId ?? null, revisionId: clean.revisionId ?? null, summary: clean.summary ?? "" };
    } catch (error) {
      if (error instanceof JobWait) throw error;
      if (error instanceof AppError && error.statusCode < 500) {
        const info = scrub({ code: error.code, message: error.message }, revealed);
        await audit(ctxDb, { ...base, status: "error", errorCode: info.code });
        return { ok: false, error: info };
      }
      throw error;
    }
  };

  const writes = tool.risk === "write" || tool.risk === "publish";
  if (job) {
    if (writes) return job.commitStep(resultKey, (txdb) => run(txdb));
    const result = await run(db);
    return job.commitStep(resultKey, async () => result);
  }
  return writes ? db.tx(async (q) => run(txDb(db, q))) : run(db);
}
