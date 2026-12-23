import type { Db, Queryable } from "../../lib/db.ts";
import { requireRoomAccess } from "../../lib/access.ts";
import { forbidden, notFound } from "../../lib/errors.ts";
import { newId } from "../../lib/ids.ts";
import { emit } from "../../lib/outbox.ts";
import type { Actor, Principal } from "../../lib/principal.ts";
import { type ActiveTask, activeTaskOf, blockTask, publishDesk } from "../desk/ownership.ts";
import { postMessage } from "../messages/service.ts";
import { capabilitiesFor } from "../permissions/capabilities.ts";
import { getTool } from "../tools/registry.ts";
import type { ApprovalRow } from "../tools/service.ts";
import { alertFingerprint, esProyectoEjemplo } from "./fingerprint.ts";

/**
 * Avisos: todo lo que necesita que una persona mire o destrabe. Las aprobaciones de
 * herramientas y las decisiones de flujos tienen su propia tabla; acá viven las demás
 * contingencias (faltan medios, tarea atascada, revisión, denegación, proyecto terminado).
 * Protocolo: cada aviso nuevo deja un mensaje en la sala que menciona a la persona
 * responsable, se ve en el botón Avisos y, si sigue abierto, recibe un recordatorio.
 */

export type AlertKind = "missing_means" | "stuck" | "review" | "denied" | "project_done";
export type AlertSeverity = "action" | "info";

export const AlertEvents = { raised: "alert.raised", resolved: "alert.resolved" } as const;

/** Un aviso abierto sin respuesta recibe un único recordatorio pasado este tiempo. */
export const REMIND_AFTER_MS = 4 * 60 * 60_000;

export interface AlertRow {
  id: string;
  org_id: string;
  room_id: string;
  kind: AlertKind;
  severity: AlertSeverity;
  task_id: string | null;
  project_id: string | null;
  agent_id: string | null;
  title: string;
  reason: string;
  needed: string;
  means: string | null;
  status: "open" | "resolved" | "dismissed";
  dedupe_key: string;
  created_at: Date;
  notified_at: Date | null;
  reminded_at: Date | null;
  fingerprint?: string | null;
  occurrences?: number;
  last_seen_at?: Date | null;
  cause?: string | null;
  state?: string;
  human_request?: unknown;
  assigned_to?: string | null;
  request_id?: string | null;
  request_question?: string | null;
  request_fields?: unknown;
}

export interface RaiseAlertInput {
  orgId: string;
  roomId: string;
  kind: AlertKind;
  severity?: AlertSeverity;
  taskId?: string | null;
  projectId?: string | null;
  agentId?: string | null;
  title: string;
  reason?: string;
  needed?: string;
  means?: string | null;
  dedupeKey: string;
  fingerprint?: string;
  cause?: string;
}

const KIND_LABEL: Record<AlertKind, string> = {
  missing_means: "Falta algo para seguir",
  stuck: "La tarea no avanza",
  review: "Listo para revisar",
  denied: "Permiso denegado",
  project_done: "Proyecto terminado"
};

const clip = (text: string | null | undefined, max: number) => String(text ?? "").replace(/\s+\n/g, "\n").trim().slice(0, max);

/** Abre un aviso (uno solo abierto por dedupeKey) y, si es nuevo, lo anuncia en la sala. */
export async function raiseAlert(db: Db, input: RaiseAlertInput): Promise<{ alert: AlertRow; created: boolean }> {
  const result = await db.tx((q) => insertAlert(q, input));
  if (result.created) await announce(db, result.alert, false);
  return result;
}

/**
 * Sólo registra el aviso y el evento, dentro de la transacción del llamador. Para cuando la
 * persona ya sabe lo que pasó (p. ej. ella misma denegó) y no hace falta un mensaje en la sala.
 */
export async function insertAlert(q: Queryable, input: RaiseAlertInput): Promise<{ alert: AlertRow; created: boolean }> {
  const dedupeKey = input.dedupeKey.slice(0, 300);
  const fingerprint = (input.fingerprint ?? alertFingerprint(input.kind, dedupeKey, input.title)).slice(0, 300);
  // El cierre de un proyecto de ejemplo no abre avisos nuevos: sólo suma al que ya esté abierto.
  if (input.kind === "project_done" && esProyectoEjemplo(input.title)) {
    const [existing] = await q.query<AlertRow>(
      "SELECT * FROM alert WHERE org_id = $1 AND fingerprint = $2 AND status = 'open' ORDER BY created_at ASC LIMIT 1",
      [input.orgId, fingerprint]
    );
    if (existing) {
      const [updated] = await q.query<AlertRow>(
        "UPDATE alert SET occurrences = occurrences + 1, last_seen_at = now() WHERE id = $1 RETURNING *",
        [existing.id]
      );
      return { alert: updated!, created: false };
    }
    // No hay aviso abierto: no se crea uno para un proyecto de ejemplo.
    return {
      alert: {
        id: "00000000-0000-0000-0000-000000000000", org_id: input.orgId, room_id: input.roomId,
        kind: input.kind, severity: input.severity ?? "info", task_id: input.taskId ?? null,
        project_id: input.projectId ?? null, agent_id: input.agentId ?? null, title: clip(input.title, 220),
        reason: clip(input.reason, 1200), needed: clip(input.needed, 800), means: input.means ?? null,
        status: "dismissed", dedupe_key: dedupeKey, created_at: new Date(), notified_at: null, reminded_at: null,
        fingerprint, occurrences: 0, last_seen_at: new Date(), cause: input.cause ?? "proyecto_ejemplo",
        state: "cerrado", human_request: null, assigned_to: null
      },
      created: false
    };
  }
  const [row] = await q.query<AlertRow>(
    `INSERT INTO alert (id, org_id, room_id, kind, severity, task_id, project_id, agent_id, title, reason, needed, means, dedupe_key, fingerprint, occurrences, last_seen_at, cause)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, 1, now(), $15)
     ON CONFLICT (org_id, dedupe_key) WHERE status = 'open' DO NOTHING
     RETURNING *`,
    [newId(), input.orgId, input.roomId, input.kind, input.severity ?? "action", input.taskId ?? null, input.projectId ?? null,
      input.agentId ?? null, clip(input.title, 220), clip(input.reason, 1200), clip(input.needed, 800), input.means ?? null,
      dedupeKey, fingerprint, input.cause ?? null]
  );
  if (!row) {
    // Mismo problema con otra clave: si hay un aviso abierto con la misma huella, se suma el contador.
    const [byFingerprint] = await q.query<AlertRow>(
      "SELECT * FROM alert WHERE org_id = $1 AND fingerprint = $2 AND status = 'open' ORDER BY created_at ASC LIMIT 1",
      [input.orgId, fingerprint]
    );
    if (byFingerprint) {
      const [updated] = await q.query<AlertRow>(
        "UPDATE alert SET occurrences = occurrences + 1, last_seen_at = now() WHERE id = $1 RETURNING *",
        [byFingerprint.id]
      );
      return { alert: updated!, created: false };
    }
    const [existing] = await q.query<AlertRow>(
      "SELECT * FROM alert WHERE org_id = $1 AND dedupe_key = $2 AND status = 'open'",
      [input.orgId, dedupeKey]
    );
    return { alert: existing!, created: false };
  }
  await emit(q, {
    orgId: row.org_id, roomId: row.room_id, type: AlertEvents.raised,
    payload: { alertId: row.id, kind: row.kind }, actor: principalOf(row)
  });
  return { alert: row, created: true };
}

function principalOf(row: Pick<AlertRow, "agent_id">): Principal | undefined {
  return row.agent_id ? { type: "agent", id: row.agent_id } : undefined;
}

/** La persona a cargo: quien coordina el proyecto si es humano; si no, quien es dueño o editor de la sala. */
export async function responsibleHuman(q: Queryable, roomId: string, projectId: string | null): Promise<{ id: string; name: string } | null> {
  if (projectId) {
    const [coordinator] = await q.query<{ id: string; name: string }>(
      `SELECT u.id, u.name FROM desk_project p JOIN app_user u ON u.id = p.coordinator_id
        WHERE p.id = $1 AND p.coordinator_type = 'human'`,
      [projectId]
    );
    if (coordinator) return coordinator;
  }
  const [member] = await q.query<{ id: string; name: string }>(
    `SELECT u.id, u.name FROM room_membership m JOIN app_user u ON u.id = m.principal_id
      WHERE m.room_id = $1 AND m.principal_type = 'human' AND m.role IN ('owner', 'editor')
      ORDER BY (m.role = 'owner') DESC, m.created_at ASC LIMIT 1`,
    [roomId]
  );
  return member ?? null;
}

/** El mensaje del protocolo de aviso: qué pasó, por qué y qué hace falta de la persona. */
export function noticeText(row: Pick<AlertRow, "kind" | "severity" | "title" | "reason" | "needed">, mention: string | null, reminder: boolean): string {
  const head = reminder
    ? `¿Seguís con esto? · ${KIND_LABEL[row.kind]}: ${row.title}`
    : `${KIND_LABEL[row.kind]}: ${row.title}`;
  const lines = [head];
  if (row.reason) lines.push(row.reason);
  if (row.needed) lines.push(`Qué necesito de vos: ${row.needed}`);
  if (row.severity === "action") lines.push("Lo podés responder en Avisos, arriba a la derecha.");
  if (mention) lines.push(`@${mention}`);
  return lines.join("\n");
}

async function announce(db: Db, row: AlertRow, reminder: boolean): Promise<void> {
  if (!row.agent_id) return;
  const human = await responsibleHuman(db, row.room_id, row.project_id);
  const actor: Actor = { orgId: row.org_id, principal: { type: "agent", id: row.agent_id } };
  try {
    await postMessage(db, actor, row.room_id, {
      idempotencyKey: `${reminder ? "alert-reminder" : "alert"}:${row.id}`,
      text: noticeText(row, human?.name ?? null, reminder)
    });
  } catch {
    // Si el agente ya no está en la sala, el aviso igual queda en el botón Avisos.
  }
  await db.query(`UPDATE alert SET ${reminder ? "reminded_at" : "notified_at"} = now() WHERE id = $1`, [row.id]);
}

/** Recordatorio único para avisos que piden acción y siguen abiertos. */
export async function remindAlerts(db: Db, now = new Date()): Promise<number> {
  const rows = await db.query<AlertRow>(
    `SELECT * FROM alert
      WHERE status = 'open' AND severity = 'action' AND reminded_at IS NULL
        AND state <> 'esperando_persona' AND assigned_to IS NULL
        AND notified_at IS NOT NULL AND notified_at <= $1::timestamptz
      ORDER BY created_at LIMIT 20`,
    [new Date(now.getTime() - REMIND_AFTER_MS)]
  );
  for (const row of rows) await announce(db, row, true);
  return rows.length;
}

/** Vuelve a poner en marcha la tarea que el aviso tenía bloqueada. */
async function unblockTask(q: Queryable, taskId: string | null): Promise<boolean> {
  if (!taskId) return false;
  const rows = await q.query(
    `UPDATE desk_task SET status = 'en curso', block_kind = NULL, block_reason = '', idle_turns = 0
      WHERE id = $1 AND status = 'bloqueado' AND block_kind IS NOT NULL RETURNING id`,
    [taskId]
  );
  return rows.length > 0;
}

async function closeAlert(q: Queryable, row: AlertRow, status: "resolved" | "dismissed", by?: Principal): Promise<void> {
  await q.query(
    `UPDATE alert SET status = $2, state = 'cerrado', resolved_at = now(), resolved_by_type = $3, resolved_by_id = $4 WHERE id = $1 AND status = 'open'`,
    [row.id, status, by?.type ?? null, by?.id ?? null]
  );
  // Si el aviso tenía un pedido del centinela esperando respuesta, queda atendido.
  await q.query(
    "UPDATE centinela_request SET status = 'resuelto', resolved_at = now() WHERE alert_id = $1 AND status = 'pendiente'",
    [row.id]
  );
  await emit(q, { orgId: row.org_id, roomId: row.room_id, type: AlertEvents.resolved, payload: { alertId: row.id, status }, actor: by });
}

/**
 * Acción de una persona sobre un aviso. retry y resolve destraban la tarea (vuelve a
 * «en curso» y el agente la retoma); dismiss sólo lo cierra.
 */
export async function actOnAlert(db: Db, actor: Actor, roomId: string, alertId: string, action: "resolve" | "retry" | "dismiss") {
  if (actor.principal.type !== "human") throw forbidden("Los avisos los resuelve una persona.");
  return db.tx(async (q) => {
    const { room } = await requireRoomAccess(q, actor, roomId, "write");
    const [row] = await q.query<AlertRow>("SELECT * FROM alert WHERE id = $1 AND room_id = $2 AND org_id = $3", [alertId, room.id, actor.orgId]);
    if (!row) throw notFound("No encontramos ese aviso.");
    if (row.status !== "open") return { alert: toDto(row, room.name, true) };
    await closeAlert(q, row, action === "dismiss" ? "dismissed" : "resolved", actor.principal);
    let moved = false;
    if (row.kind === "review" && row.task_id && action !== "dismiss") {
      // Revisión: resolver la aprueba (listo); reintentar la devuelve al agente.
      moved = (await q.query(
        "UPDATE desk_task SET status = $2 WHERE id = $1 AND status = 'en revision' RETURNING id",
        [row.task_id, action === "resolve" ? "listo" : "en curso"]
      )).length > 0;
    } else if (action !== "dismiss") {
      moved = await unblockTask(q, row.task_id);
    }
    if (moved) await publishDesk(q, actor, room.id);
    const [fresh] = await q.query<AlertRow>("SELECT * FROM alert WHERE id = $1", [row.id]);
    return { alert: toDto(fresh!, room.name, true) };
  });
}

/** Cierra solo los avisos que ya no aplican (la tarea cambió de estado, se cargó la credencial...). */
export async function autoResolve(q: Queryable, where: { orgId: string; taskId?: string; kinds?: AlertKind[]; ids?: string[] }): Promise<number> {
  const rows = await q.query<AlertRow>(
    `SELECT * FROM alert
      WHERE org_id = $1 AND status = 'open'
        AND ($2::uuid IS NULL OR task_id = $2::uuid)
        AND ($3::text[] IS NULL OR kind = ANY($3::text[]))
        AND ($4::uuid[] IS NULL OR id = ANY($4::uuid[]))`,
    [where.orgId, where.taskId ?? null, where.kinds ?? null, where.ids ?? null]
  );
  for (const row of rows) await closeAlert(q, row, "resolved");
  return rows.length;
}

/** Avisos de bloqueo agrupados por proyecto que ya no tienen ninguna tarea bloqueada. */
export async function resolveUnblocked(db: Db): Promise<number> {
  const rows = await db.query<AlertRow>(
    `SELECT a.* FROM alert a
      WHERE a.status = 'open' AND a.project_id IS NOT NULL AND a.dedupe_key LIKE 'blocked:%'
        AND NOT EXISTS (
          SELECT 1 FROM desk_task t WHERE t.project_id = a.project_id AND t.status = 'bloqueado'
        )
      LIMIT 100`
  );
  if (rows.length) await db.tx(async (q) => { for (const row of rows) await closeAlert(q, row, "resolved"); });
  return rows.length;
}

/**
 * Avisos cuya causa ya cambió: la tarea se destrabó, la revisaron o la borraron, o el
 * agente que estaba ocupado terminó (pedido de handoff sin entregar).
 */
export async function resolveStale(db: Db): Promise<number> {
  const rows = await db.query<AlertRow>(
    `SELECT a.* FROM alert a LEFT JOIN desk_task t ON t.id = a.task_id
      WHERE a.status = 'open'
        AND (
          (a.task_id IS NOT NULL
            AND (t.id IS NULL
              OR (a.kind = 'review' AND t.status <> 'en revision')
              OR (a.dedupe_key LIKE 'watch_cap:%' AND t.status = 'listo')
              OR (a.kind IN ('missing_means', 'stuck', 'denied') AND a.dedupe_key NOT LIKE 'watch_cap:%' AND t.status <> 'bloqueado')))
          OR (a.kind = 'stuck' AND a.dedupe_key LIKE 'watch_cap:project:%'
            AND NOT EXISTS (SELECT 1 FROM desk_task t WHERE t.project_id = a.project_id AND t.status <> 'listo'))
          OR (a.kind = 'stuck' AND a.dedupe_key LIKE 'handoff_busy:%'
            AND NOT EXISTS (
              SELECT 1 FROM job j
               WHERE j.room_id = a.room_id AND j.agent_id = a.agent_id
                 AND j.kind IN ('agent.reply', 'agent.task', 'agent.wake')
                 AND j.status IN ('queued', 'running', 'waiting')))
        )
      LIMIT 100`
  );
  if (rows.length) await db.tx(async (q) => { for (const row of rows) await closeAlert(q, row, "resolved"); });
  return rows.length;
}

/**
 * Se guardó un secreto en la bóveda: los avisos de «faltan medios» que esperaban esa
 * credencial (o una herramienta que la usa) se cierran y sus tareas se retoman.
 */
export async function resolveForSecret(db: Db, actor: Actor, name: string): Promise<number> {
  const orgId = actor.orgId;
  const open = await db.query<AlertRow>(
    "SELECT * FROM alert WHERE org_id = $1 AND status = 'open' AND kind = 'missing_means' AND means IS NOT NULL",
    [orgId]
  );
  const matches = open.filter((row) => {
    if (row.means === `secret:${name}` || row.means === name) return true;
    const secrets = getTool(row.means!.replace(/^tool:/, ""))?.secrets;
    return Array.isArray(secrets) && secrets.includes(name);
  });
  if (!matches.length) return 0;
  await db.tx(async (q) => {
    const rooms = new Set<string>();
    for (const row of matches) {
      await closeAlert(q, row, "resolved", actor.principal);
      if (await unblockTask(q, row.task_id)) rooms.add(row.room_id);
    }
    for (const roomId of rooms) await publishDesk(q, actor, roomId);
  });
  return matches.length;
}

/**
 * Frena la tarea del agente y avisa: el agente no puede seguir solo (faltan medios, no avanza,
 * le denegaron un paso). La tarea queda «bloqueado» con el motivo hasta que una persona la destrabe.
 */
export async function blockAndAlert(db: Db, input: {
  orgId: string;
  roomId: string;
  agentId: string;
  task: Pick<ActiveTask, "id" | "title" | "project_id">;
  kind: "missing_means" | "stuck" | "denied";
  reason: string;
  needed: string;
  means?: string | null;
}): Promise<{ alert: AlertRow; created: boolean }> {
  const agent: Actor = { orgId: input.orgId, principal: { type: "agent", id: input.agentId } };
  await db.tx(async (q) => {
    if (await blockTask(q, input.task.id, input.kind, input.reason)) await publishDesk(q, agent, input.roomId);
  });
  return raiseAlert(db, {
    orgId: input.orgId, roomId: input.roomId, kind: input.kind, taskId: input.task.id, projectId: input.task.project_id,
    agentId: input.agentId, title: input.task.title, reason: input.reason, needed: input.needed, means: input.means ?? null,
    dedupeKey: `${input.kind}:${input.task.id}`
  });
}

/**
 * Una persona denegó un paso que pidió un agente: su tarea queda bloqueada (no insiste) y el
 * aviso permite reintentar por otro camino o descartarlo. No se anuncia en la sala: lo decidió ella.
 */
export async function onApprovalRejected(q: Queryable, approval: ApprovalRow, actor: Actor): Promise<void> {
  if (approval.status !== "rejected" || approval.requested_by_type !== "agent") return;
  const task = await activeTaskOf(q, approval.room_id, approval.requested_by_id);
  if (!task) return;
  const definition = getTool(approval.tool_id);
  const tool = definition?.name ?? approval.tool_id;
  // La capacidad es el permiso real que faltó: se nombra con la tool y la sala donde se habilita.
  const capabilities = definition ? capabilitiesFor(definition) : [approval.tool_id.split(".")[0] ?? approval.tool_id];
  const capability = capabilities.join(" y ");
  const [room] = await q.query<{ name: string }>("SELECT name FROM room WHERE id = $1", [approval.room_id]);
  const roomName = room?.name ?? "esta sala";
  const reason = `Se denegó «${tool}» (capacidad «${capability}») en la sala «${roomName}»${approval.reason ? `: ${approval.reason}` : "."}`;
  await blockTask(q, task.id, "denied", reason);
  await insertAlert(q, {
    orgId: approval.org_id, roomId: approval.room_id, kind: "denied", taskId: task.id, projectId: task.project_id,
    agentId: approval.requested_by_id, title: task.title, reason,
    needed: `Pedile a alguien con rol owner o editor en la sala «${roomName}» que habilite la capacidad «${capability}», o tocá Reintentar para que el agente busque otro camino.`,
    dedupeKey: `denied:${task.id}`
  });
  await q.query("UPDATE alert SET notified_at = now() WHERE dedupe_key = $1 AND status = 'open' AND notified_at IS NULL", [`denied:${task.id}`]);
  await publishDesk(q, actor, approval.room_id);
}

export interface AlertDto {
  source: "alert" | "tool_approval";
  id: string;
  kind: AlertKind | "tool_approval";
  kindLabel: string;
  severity: AlertSeverity;
  roomId: string;
  roomName: string;
  title: string;
  reason: string;
  needed: string;
  taskId: string | null;
  createdAt: string;
  canAct: boolean;
  toolId?: string;
  args?: unknown;
  requestedBy?: string;
  /** Pedido del centinela esperando respuesta de una persona de la sala. */
  request?: { id: string; question: string; fields: Array<{ name: string; label: string; secreto?: boolean }> } | null;
  assignedTo?: string | null;
  state?: string;
  /** De dónde salió el pedido, para que «Revisar» lleve al contexto correcto. */
  origin?: ApprovalOrigin;
}

export interface ApprovalOrigin {
  type: "chat" | "task" | "workflow" | "schedule" | "other";
  label: string;
  messageId?: string;
  taskId?: string;
}

export function approvalOrigin(jobKind: string | null, payload: Record<string, unknown> | null): ApprovalOrigin {
  const text = (key: string) => typeof payload?.[key] === "string" ? payload[key] as string : undefined;
  const messageId = text("messageId");
  if (jobKind === "agent.reply" && messageId) return { type: "chat", label: "Respuesta a un mensaje de la sala", messageId };
  if (jobKind === "agent.task") {
    const taskId = text("taskId");
    return { type: "task", label: "Tarea asignada al agente", ...(taskId ? { taskId } : {}), ...(messageId ? { messageId } : {}) };
  }
  if (jobKind?.startsWith("workflow.")) return { type: "workflow", label: "Paso de un flujo de trabajo" };
  if (jobKind?.startsWith("schedule.")) return { type: "schedule", label: "Tarea programada" };
  return { type: "other", label: "Trabajo en segundo plano del agente", ...(messageId ? { messageId } : {}) };
}

function toDto(row: AlertRow, roomName: string, canAct: boolean): AlertDto {
  const fields = Array.isArray(row.request_fields) ? row.request_fields as Array<{ name: string; label: string; secreto?: boolean }> : [];
  return {
    source: "alert", id: row.id, kind: row.kind, kindLabel: KIND_LABEL[row.kind], severity: row.severity,
    roomId: row.room_id, roomName, title: row.title, reason: row.reason, needed: row.needed,
    taskId: row.task_id, createdAt: new Date(row.created_at).toISOString(), canAct,
    request: row.request_id ? { id: row.request_id, question: row.request_question ?? "", fields } : null,
    assignedTo: row.assigned_to ?? null, state: row.state ?? "abierto"
  };
}

/** Todo lo que espera a la persona en sus salas: contingencias abiertas y aprobaciones de herramientas. */
export async function listAlerts(q: Queryable, actor: Actor): Promise<AlertDto[]> {
  if (actor.principal.type !== "human") throw forbidden();
  const alerts = await q.query<AlertRow & { room_name: string; role: string }>(
    `SELECT a.*, r.name AS room_name, m.role, cr.id AS request_id, cr.question AS request_question, cr.fields AS request_fields
       FROM alert a
       JOIN room r ON r.id = a.room_id AND r.archived_at IS NULL
       JOIN room_membership m ON m.room_id = a.room_id AND m.principal_type = 'human' AND m.principal_id = $1
       LEFT JOIN LATERAL (
         SELECT cr.id, cr.question, cr.fields FROM centinela_request cr
          WHERE cr.alert_id = a.id AND cr.status = 'pendiente' ORDER BY cr.created_at LIMIT 1
       ) cr ON true
      WHERE a.org_id = $2 AND a.status = 'open'
      ORDER BY a.created_at ASC LIMIT 100`,
    [actor.principal.id, actor.orgId]
  );
  const approvals = await q.query<{
    id: string; room_id: string; room_name: string; role: string; tool_id: string; args: unknown;
    reason: string; created_at: Date; requested_by_type: string; requester: string | null;
    job_kind: string | null; job_payload: Record<string, unknown> | null;
  }>(
    `SELECT t.id, t.room_id, r.name AS room_name, m.role, t.tool_id, t.args, t.reason, t.created_at, t.requested_by_type,
            coalesce(ag.name, u.name) AS requester, j.kind AS job_kind, j.payload AS job_payload
       FROM tool_approval t
       LEFT JOIN job j ON j.id = t.job_id
       JOIN room r ON r.id = t.room_id AND r.archived_at IS NULL
       JOIN room_membership m ON m.room_id = t.room_id AND m.principal_type = 'human' AND m.principal_id = $1
       LEFT JOIN agent ag ON t.requested_by_type = 'agent' AND ag.id = t.requested_by_id
       LEFT JOIN app_user u ON t.requested_by_type = 'human' AND u.id = t.requested_by_id
      WHERE t.org_id = $2 AND t.status = 'pending'
      ORDER BY t.created_at ASC LIMIT 100`,
    [actor.principal.id, actor.orgId]
  );
  const canAct = (role: string) => role === "owner" || role === "editor";
  return [
    ...approvals.map((row): AlertDto => ({
      source: "tool_approval", id: row.id, kind: "tool_approval", kindLabel: "Aprobación", severity: "action",
      roomId: row.room_id, roomName: row.room_name,
      title: `${row.requester ?? "Un agente"} quiere usar ${getTool(row.tool_id)?.name ?? row.tool_id}`,
      reason: row.reason ?? "", needed: "Aprobá o denegá este paso.", taskId: null,
      createdAt: new Date(row.created_at).toISOString(), canAct: canAct(row.role),
      toolId: row.tool_id, args: row.args, requestedBy: row.requester ?? undefined,
      origin: approvalOrigin(row.job_kind, row.job_payload)
    })),
    ...alerts.map((row) => toDto(row, row.room_name, canAct(row.role)))
  ].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}
