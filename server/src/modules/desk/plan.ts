import { createHash } from "node:crypto";
import { requireRoomAccess } from "../../lib/access.ts";
import { isUuid, json, type Db, type Queryable } from "../../lib/db.ts";
import { badRequest, conflict, forbidden, notFound } from "../../lib/errors.ts";
import { newId } from "../../lib/ids.ts";
import type { Actor, Principal } from "../../lib/principal.ts";
import { complete } from "../llm/gateway.ts";
import { connectionReady, orgConnections } from "../llm/connections.ts";
import { loadRouting, selectChain } from "../llm/routing.ts";
import type { Runtime } from "../jobs/runtime.ts";
import {
  activeProject,
  addDeskTask,
  agentForSkill,
  deskSnapshot,
  editDeskTask,
  publishDesk,
  taskStem,
  type DeskAgent,
  type DeskView
} from "./ownership.ts";
import { PROPOSAL_COLUMNS, toProposalView, type ProposalRow } from "./plan-view.ts";
import {
  countStatuses,
  type PlanChange,
  type PlanChangeReplan,
  type PlanDraftInput,
  type PlanGenerator,
  type PlanLastProposal,
  type PlanMember,
  type PlanOwnerRef,
  type PlanProposalView,
  type PlanSource,
  type PlanTaskState,
  type PlanTaskStatus,
  type PlanWorkState
} from "./plan-types.ts";

/** Cada cuánto se puede repetir una propuesta con el mismo estado del plan. */
export const PLAN_INTERVAL_MS = 30 * 60_000;

const REPLAN_STATUSES = new Set<PlanTaskStatus>(["pendiente", "en curso", "en revision", "bloqueado"]);
const CLOSE_EVIDENCE = /evidencia\s*:/i;

const cleanLine = (value: unknown, max: number): string =>
  typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "";

const cleanBlock = (value: unknown, max: number): string =>
  typeof value === "string"
    ? value.replace(/\r\n/g, "\n").split("\n").map((line) => line.replace(/[ \t]+/g, " ").trim()).join("\n").trim().slice(0, max)
    : "";

const excerpt = (text: string, max = 180): string => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
};

function asJsonArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value) as unknown;
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

async function principalName(q: Queryable, principal: Principal): Promise<string> {
  if (principal.type === "agent") {
    const [row] = await q.query<{ name: string }>("SELECT name FROM agent WHERE id = $1", [principal.id]);
    return row?.name ?? "Agente";
  }
  const [row] = await q.query<{ name: string }>("SELECT name FROM app_user WHERE id = $1", [principal.id]);
  return row?.name ?? "Alguien";
}

function blockReasonOf(task: PlanTaskState): string {
  const explicit = task.blockReason.trim();
  if (explicit) return explicit;
  const match = task.details.match(/(?:^|\n)\s*(?:[-*]\s*)?(?:bloqueo|nota)\s*:\s*([^\n]+)/i);
  if (match?.[1]) return match[1].trim();
  const lines = task.details.split("\n").map((line) => line.trim()).filter(Boolean);
  return lines[lines.length - 1] ?? "";
}

function evidenceOf(task: PlanTaskState): string {
  const note = [task.blockReason, task.details].map((part) => part.trim()).filter(Boolean).join(" · ");
  const parts = [
    `estado: ${task.status}`,
    task.owner ? `responsable: ${task.owner.name}` : "sin responsable",
    note ? `detalle: ${excerpt(note, 150)}` : ""
  ].filter(Boolean);
  return parts.join(" · ").slice(0, 280);
}

/** Lee el estado real de un proyecto y sus tareas: es la base de la propuesta y de su validación. */
export async function loadPlanState(
  q: Queryable,
  orgId: string,
  roomId: string,
  projectId: string
): Promise<PlanWorkState | null> {
  if (!isUuid(projectId)) return null;
  const [project] = await q.query<{
    id: string; title: string; status: string; coordinator_type: "human" | "agent"; coordinator_id: string;
  }>(
    "SELECT id, title, status, coordinator_type, coordinator_id FROM desk_project WHERE id = $1 AND room_id = $2 AND org_id = $3",
    [projectId, roomId, orgId]
  );
  if (!project) return null;
  const coordinatorName = await principalName(q, { type: project.coordinator_type, id: project.coordinator_id });
  const rows = await q.query<{
    id: string; title: string; status: PlanTaskStatus; skill: string | null;
    owner_type: "human" | "agent" | null; owner_id: string | null; owner_name: string | null;
    parent_id: string | null; sequence: number; details: string; block_reason: string;
    created_at: Date; updated_at: Date;
  }>(
    `SELECT t.id, t.title, t.status, t.skill, t.owner_type, t.owner_id, t.parent_id, t.sequence, t.details,
            coalesce(t.block_reason, '') AS block_reason, t.created_at, t.updated_at,
            coalesce(a.name, u.name) AS owner_name
       FROM desk_task t
       LEFT JOIN agent a ON t.owner_type = 'agent' AND a.id = t.owner_id
       LEFT JOIN app_user u ON t.owner_type = 'human' AND u.id = t.owner_id
      WHERE t.project_id = $1 AND t.room_id = $2
      ORDER BY t.sequence, t.created_at`,
    [projectId, roomId]
  );
  const tasks: PlanTaskState[] = rows.map((row) => ({
    id: row.id,
    title: row.title,
    status: row.status,
    skill: row.skill,
    owner: row.owner_type && row.owner_id
      ? { type: row.owner_type, id: row.owner_id, name: row.owner_name ?? "Alguien" }
      : null,
    parentId: row.parent_id,
    sequence: row.sequence,
    details: row.details ?? "",
    blockReason: row.block_reason ?? "",
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString()
  }));
  const members = await q.query<PlanMember>(
    `SELECT 'agent' AS type, a.id, a.name, a.slug, a.role
       FROM room_membership m
       JOIN agent a ON a.id = m.principal_id AND a.archived_at IS NULL
      WHERE m.room_id = $1 AND m.principal_type = 'agent'
     UNION ALL
     SELECT 'human' AS type, u.id, u.name, NULL AS slug, u.title AS role
       FROM room_membership m
       JOIN app_user u ON u.id = m.principal_id AND u.disabled_at IS NULL
      WHERE m.room_id = $1 AND m.principal_type = 'human'
     ORDER BY name`,
    [roomId]
  );
  const [last] = await q.query<{ id: string; status: PlanLastProposal["status"]; signature: string; created_at: Date }>(
    "SELECT id, status, signature, created_at FROM desk_plan_proposal WHERE project_id = $1 ORDER BY created_at DESC LIMIT 1",
    [projectId]
  );
  const signature = createHash("sha256").update(JSON.stringify([
    project.id,
    project.title,
    rows.map((row) => [
      row.id, row.title, row.status, row.owner_type, row.owner_id, row.sequence,
      row.details, row.block_reason, new Date(row.updated_at).toISOString()
    ])
  ])).digest("hex");
  return {
    orgId,
    roomId,
    projectId: project.id,
    projectTitle: project.title,
    coordinator: { type: project.coordinator_type, id: project.coordinator_id, name: coordinatorName },
    tasks,
    members,
    progress: countStatuses(tasks),
    signature,
    lastProposal: last
      ? { id: last.id, status: last.status, signature: last.signature, createdAt: new Date(last.created_at).toISOString() }
      : null
  };
}

function stateSummary(state: PlanWorkState): string {
  const p = state.progress;
  return `Avance de «${state.projectTitle}»: ${p.done} de ${p.total} tareas listas, ${p.inProgress} en curso, ${p.pending} pendientes, ${p.inReview} en revisión y ${p.blocked} bloqueadas.`;
}

function buildSummary(changes: ReadonlyArray<{ kind: string }>, state: PlanWorkState): string {
  const labels: Record<string, string> = { create: "crear", close: "cerrar", reassign: "reasignar", replan: "replanificar", reorder: "reordenar" };
  const counts = new Map<string, number>();
  for (const change of changes) counts.set(change.kind, (counts.get(change.kind) ?? 0) + 1);
  const parts = [...counts.entries()].map(([kind, count]) => `${labels[kind] ?? kind} ${count}`);
  return `Rediseño de plan para «${state.projectTitle}»: ${parts.join(", ")}.`;
}

/** Prompt con el estado real del proyecto para que el modelo proponga un rediseño concreto. */
export function planPrompt(state: PlanWorkState): string {
  const p = state.progress;
  const taskLines = state.tasks.length
    ? state.tasks.map((task) => {
      const owner = task.owner ? `${task.owner.name} (${task.owner.type}:${task.owner.id})` : "sin responsable";
      const detail = [task.blockReason ? `bloqueo: ${task.blockReason}` : "", task.details ? `detalle: ${excerpt(task.details, 220)}` : ""].filter(Boolean).join(" · ");
      return `- [${task.id}] «${task.title}» — ${task.status} · responsable: ${owner} · orden: ${task.sequence}${task.parentId ? ` · subtarea de ${task.parentId}` : ""}${detail ? ` · ${detail}` : ""}`;
    }).join("\n")
    : "- sin tareas";
  const memberLines = state.members.length
    ? state.members.map((member) => `- ${member.type}: ${member.name}${member.slug ? ` (${member.slug})` : ""} · id=${member.id}`).join("\n")
    : "- sin miembros";
  return [
    `Proyecto: «${state.projectTitle}» (id=${state.projectId}). Coordinador: ${state.coordinator.name} (${state.coordinator.type}:${state.coordinator.id}).`,
    `Avance: ${p.done}/${p.total} listas · ${p.inProgress} en curso · ${p.pending} pendientes · ${p.inReview} en revisión · ${p.blocked} bloqueadas.`,
    "",
    "Tareas (usá estos ids tal cual):",
    taskLines,
    "",
    "Personas y agentes de la sala (usá estos ids y tipos tal cual):",
    memberLines
  ].join("\n");
}

const PLAN_SYSTEM = [
  "Sos el coordinador del plan de una mesa de trabajo de Ágora.",
  "Leé el estado real del proyecto y proponé un rediseño concreto del plan de trabajo.",
  "Devolvé SOLO JSON con esta forma: {\"summary\":\"...\",\"reasoning\":\"...\",\"changes\":[...]}.",
  "Cada cambio es uno de:",
  "- {\"kind\":\"create\",\"title\":\"...\",\"owner\":{\"type\":\"agent|human\",\"id\":\"...\"},\"status\":\"pendiente|en curso\",\"reason\":\"...\"} (owner y status opcionales).",
  "- {\"kind\":\"close\",\"taskId\":\"uuid\",\"reason\":\"...\"}.",
  "- {\"kind\":\"reassign\",\"taskId\":\"uuid\",\"owner\":{\"type\":\"agent|human\",\"id\":\"...\"}|null,\"reason\":\"...\"}.",
  "- {\"kind\":\"replan\",\"taskId\":\"uuid\",\"status\":\"pendiente|en curso|en revision|bloqueado\",\"note\":\"...\",\"reason\":\"...\"}.",
  "- {\"kind\":\"reorder\",\"taskIds\":[\"uuid\",\"uuid\"],\"reason\":\"...\"}.",
  "Reglas:",
  "1. Usá solo ids de tareas y de miembros de la sala que aparecen en el estado. No inventes ids.",
  "2. Cada \"reason\" cita el estado real de la tarea (estado, bloqueo, falta de responsable o evidencia del detalle).",
  "3. No cierres una tarea con subtareas abiertas ni crees una tarea equivalente a una existente.",
  "4. Hacé entre 1 y 8 cambios. Si el plan está sano, devolvé changes vacío.",
  "5. La propuesta no se aplica sola: una persona la acepta, la edita o la descarta."
].join("\n");

/** Lee el JSON de la propuesta del modelo. Si no se entiende, no hay propuesta. */
export function parsePlanDraft(text: string): PlanDraftInput | null {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const raw = JSON.parse(text.slice(start, end + 1)) as Record<string, unknown>;
    const changes = asJsonArray(raw.changes);
    const summary = cleanLine(raw.summary, 800);
    if (!summary || !changes.length) return null;
    return { summary, reasoning: cleanBlock(raw.reasoning, 4000), changes };
  } catch {
    return null;
  }
}

/**
 * Propuesta determinista armada con hechos del estado real: bloqueos que vuelven a la cola,
 * tareas sin responsable que se asignan, revisiones con evidencia que se cierran, arranque
 * de la siguiente pendiente y reordenamiento de la cola. No depende de ningún modelo.
 */
export function proposePlan(state: PlanWorkState): PlanDraftInput | null {
  const open = state.tasks.filter((task) => task.status !== "listo");
  if (!open.length) return null;
  const agents: DeskAgent[] = state.members
    .filter((member) => member.type === "agent")
    .map((member) => ({ id: member.id, slug: member.slug ?? member.id, name: member.name, role: member.role ?? "" }));
  const memberKeys = new Set(state.members.map((member) => `${member.type}:${member.id}`));
  const preview = new Map(state.tasks.map((task) => [task.id, {
    status: task.status as PlanTaskStatus,
    owner: task.owner ? { type: task.owner.type as PlanOwnerRef["type"], id: task.owner.id } : null
  }]));
  const changes: unknown[] = [];
  const facts: string[] = [];

  // 1. Bloqueadas: salen de bloqueo y vuelven a la cola con el motivo anotado.
  for (const task of open.filter((item) => item.status === "bloqueado")) {
    const why = excerpt(blockReasonOf(task), 160) || "sin motivo escrito";
    changes.push({
      kind: "replan",
      taskId: task.id,
      status: "pendiente",
      note: `Replanificada por el pulso: estaba bloqueada (${why}). Reintentar y dejar el próximo paso en el detalle.`,
      reason: `Estaba bloqueada (${why}) y así no avanza. Vuelve a la cola para que el responsable la reintente.`
    });
    preview.get(task.id)!.status = "pendiente";
    facts.push(`«${task.title}» está bloqueada (${why}).`);
  }

  // 2. Sin responsable: toma el especialista de la skill o el coordinador del proyecto.
  for (const task of open.filter((item) => !preview.get(item.id)!.owner)) {
    const specialist = agentForSkill(agents, task.skill);
    const owner: PlanOwnerRef = specialist
      ? { type: "agent", id: specialist.id }
      : { type: state.coordinator.type, id: state.coordinator.id };
    if (!memberKeys.has(`${owner.type}:${owner.id}`)) continue;
    const who = specialist ? specialist.name : state.coordinator.name;
    changes.push({
      kind: "reassign",
      taskId: task.id,
      owner,
      reason: `No tiene responsable y nadie la está siguiendo. Queda a cargo de ${who}.`
    });
    preview.get(task.id)!.owner = owner;
    facts.push(`«${task.title}» no tiene responsable.`);
  }

  // 3. En revisión y con evidencia escrita en el detalle: se propone cerrarla.
  for (const task of open.filter((item) => item.status === "en revision" && CLOSE_EVIDENCE.test(item.details))) {
    changes.push({
      kind: "close",
      taskId: task.id,
      reason: "Está en revisión y el detalle ya trae evidencia escrita. Se cierra como lista."
    });
    preview.get(task.id)!.status = "listo";
    facts.push(`«${task.title}» está en revisión con evidencia escrita en el detalle.`);
  }

  // 4. Si no hay nada en curso, arranca la siguiente pendiente.
  const live = open.filter((item) => preview.get(item.id)!.status !== "listo");
  if (live.length && !live.some((item) => preview.get(item.id)!.status === "en curso")) {
    const next = live
      .filter((item) => preview.get(item.id)!.status === "pendiente")
      .sort((a, b) => a.sequence - b.sequence || a.createdAt.localeCompare(b.createdAt))[0];
    if (next) {
      changes.push({
        kind: "replan",
        taskId: next.id,
        status: "en curso",
        reason: `No hay ninguna tarea en curso. «${next.title}» es la siguiente pendiente y arranca.`
      });
      preview.get(next.id)!.status = "en curso";
      facts.push("Ninguna tarea está en curso.");
    }
  }

  // 5. Ordenar la cola: primero lo que está en curso, después lo pendiente, revisión y bloqueo.
  const rank: Record<string, number> = { "en curso": 0, pendiente: 1, "en revision": 2, bloqueado: 3 };
  const currentOrder = [...live]
    .sort((a, b) => a.sequence - b.sequence || a.createdAt.localeCompare(b.createdAt))
    .map((task) => task.id);
  const desired = [...currentOrder].sort((a, b) =>
    (rank[preview.get(a)!.status] ?? 9) - (rank[preview.get(b)!.status] ?? 9)
    || currentOrder.indexOf(a) - currentOrder.indexOf(b));
  if (currentOrder.length >= 2 && desired.join(",") !== currentOrder.join(",")) {
    changes.push({
      kind: "reorder",
      taskIds: desired,
      reason: "Ordenar la cola: primero lo que está en curso, después lo pendiente y al final lo que espera revisión."
    });
    facts.push("El orden de la cola no prioriza lo que está en curso.");
  }

  if (!changes.length) return null;
  const summary = buildSummary(changes as Array<{ kind: string }>, state);
  const reasoning = [
    stateSummary(state),
    ...facts.map((fact) => `- ${fact}`),
    `Para eso propongo ${changes.length} cambio(s) en el plan. Nada se aplica hasta que una persona acepte la propuesta.`
  ].join("\n");
  return { summary, reasoning, changes };
}

function ownerRef(value: unknown, members: Map<string, PlanMember>): PlanOwnerRef | null | "invalid" {
  if (value === null || value === undefined) return null;
  if (typeof value !== "object") return "invalid";
  const raw = value as Record<string, unknown>;
  const type = raw.type === "agent" || raw.type === "human" ? raw.type : null;
  const id = typeof raw.id === "string" ? raw.id : "";
  const member = type && id ? members.get(`${type}:${id}`) : undefined;
  return member ? { type: member.type, id: member.id } : "invalid";
}

/** Descarta cambios que no aplican al estado real; completa la evidencia citada. */
export function validatePlanChanges(state: PlanWorkState, input: unknown): PlanChange[] {
  const items = asJsonArray(input);
  const tasks = new Map(state.tasks.map((task) => [task.id, task]));
  const members = new Map(state.members.map((member) => [`${member.type}:${member.id}`, member]));
  const stems = new Set(state.tasks.map((task) => taskStem(task.title)));
  const allOrder = [...state.tasks]
    .sort((a, b) => a.sequence - b.sequence || a.createdAt.localeCompare(b.createdAt))
    .map((task) => task.id);
  const changes: PlanChange[] = [];
  const closed = new Set<string>();
  const seen = new Set<string>();

  for (const item of items.slice(0, 20)) {
    if (!item || typeof item !== "object") continue;
    const raw = item as Record<string, unknown>;
    const kind = raw.kind;
    if (typeof kind !== "string") continue;
    const reason = cleanLine(raw.reason, 400);

    if (kind === "create") {
      const title = cleanLine(raw.title, 220);
      if (title.length < 3) continue;
      const stem = taskStem(title);
      if (!stem || stems.has(stem)) continue;
      const owner = ownerRef(raw.owner, members);
      if (owner === "invalid") continue;
      const status = raw.status === "en curso" ? "en curso" : "pendiente";
      changes.push({
        kind: "create",
        title,
        ...(owner ? { owner } : {}),
        status,
        reason: reason || "Tarea nueva para avanzar el plan.",
        evidence: "tarea nueva: todavía no existía en el plan"
      });
      stems.add(stem);
      continue;
    }

    if (kind === "close") {
      const task = tasks.get(String(raw.taskId ?? ""));
      if (!task || task.status === "listo" || closed.has(task.id)) continue;
      const openChild = state.tasks.some((child) => child.parentId === task.id && child.status !== "listo" && !closed.has(child.id));
      if (openChild) continue;
      const key = `close:${task.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      changes.push({
        kind: "close",
        taskId: task.id,
        reason: reason || "Está en revisión y se puede cerrar.",
        evidence: evidenceOf(task)
      });
      closed.add(task.id);
      continue;
    }

    if (kind === "reassign") {
      const task = tasks.get(String(raw.taskId ?? ""));
      if (!task) continue;
      const owner = ownerRef(raw.owner, members);
      if (owner === "invalid") continue;
      const next = owner;
      const current = task.owner ? { type: task.owner.type, id: task.owner.id } : null;
      if ((next?.type ?? null) === (current?.type ?? null) && (next?.id ?? null) === (current?.id ?? null)) continue;
      const key = `reassign:${task.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const target = next ? members.get(`${next.type}:${next.id}`) : null;
      changes.push({
        kind: "reassign",
        taskId: task.id,
        owner: next,
        reason: reason || (target ? `Queda a cargo de ${target.name}.` : "Se deja sin responsable."),
        evidence: evidenceOf(task)
      });
      continue;
    }

    if (kind === "replan") {
      const task = tasks.get(String(raw.taskId ?? ""));
      if (!task) continue;
      const status = typeof raw.status === "string" && REPLAN_STATUSES.has(raw.status as PlanTaskStatus)
        ? raw.status as PlanChangeReplan["status"]
        : null;
      if (!status) continue;
      const note = cleanBlock(raw.note, 600);
      if (status === task.status && !note) continue;
      const key = `replan:${task.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      changes.push({
        kind: "replan",
        taskId: task.id,
        status,
        ...(note ? { note } : {}),
        reason: reason || `Pasa a ${status}.`,
        evidence: evidenceOf(task)
      });
      continue;
    }

    if (kind === "reorder") {
      const rawIds = Array.isArray(raw.taskIds) ? raw.taskIds : [];
      const ids: string[] = [];
      for (const value of rawIds) {
        const id = typeof value === "string" ? value : "";
        const task = tasks.get(id);
        if (!task || task.status === "listo" || ids.includes(id)) continue;
        ids.push(id);
      }
      if (ids.length < 2) continue;
      const current = allOrder.filter((id) => ids.includes(id) && tasks.get(id)!.status !== "listo");
      if (current.length < 2 || current.join(",") === ids.join(",")) continue;
      const key = `reorder:${ids.join(",")}`;
      if (seen.has(key)) continue;
      seen.add(key);
      changes.push({
        kind: "reorder",
        taskIds: ids,
        reason: reason || "Nuevo orden de prioridad para la cola.",
        evidence: `orden actual: ${current.map((id) => {
          const task = tasks.get(id)!;
          return `«${task.title}» (${task.status})`;
        }).join(" → ")}`.slice(0, 280)
      });
    }
  }
  return changes;
}

interface StoreProposalInput {
  state: PlanWorkState;
  source: PlanSource;
  generator: PlanGenerator;
  generatedBy: { type: "human" | "agent"; id: string; name: string };
  summary: string;
  reasoning: string;
  changes: unknown;
}

/** Valida los cambios contra el estado real, completa el texto y guarda la propuesta pendiente. */
async function storeProposal(q: Queryable, input: StoreProposalInput): Promise<PlanProposalView | null> {
  const changes = validatePlanChanges(input.state, input.changes);
  if (!changes.length) return null;
  const summary = cleanLine(input.summary, 800) || buildSummary(changes, input.state);
  const reasoning = cleanBlock(input.reasoning, 4000) || stateSummary(input.state);
  await q.query("UPDATE desk_plan_proposal SET status = 'superseded' WHERE project_id = $1 AND status = 'pending'", [input.state.projectId]);
  const id = newId();
  const [row] = await q.query<ProposalRow>(
    `INSERT INTO desk_plan_proposal
       (id, org_id, room_id, project_id, status, source, summary, reasoning, changes, signature,
        generated_by_type, generated_by_id, generated_by_name, generator)
     VALUES ($1, $2, $3, $4, 'pending', $5, $6, $7, $8::jsonb, $9, $10, $11, $12, $13)
     RETURNING ${PROPOSAL_COLUMNS}`,
    [
      id, input.state.orgId, input.state.roomId, input.state.projectId, input.source,
      summary, reasoning, json(changes), input.state.signature,
      input.generatedBy.type, input.generatedBy.id, input.generatedBy.name.slice(0, 120), input.generator
    ]
  );
  return toProposalView(row!);
}

export interface PlanProposalResult {
  draft: PlanDraftInput;
  generator: PlanGenerator;
}

export type PlanProposer = (runtime: Runtime, state: PlanWorkState) => Promise<PlanProposalResult | null>;

/** Le pide la propuesta al modelo configurado; sin proveedor listo, devuelve null. */
export async function askModelForPlan(runtime: Runtime, state: PlanWorkState): Promise<PlanDraftInput | null> {
  const routing = (await loadRouting(runtime.db, state.orgId)).config;
  const agentId = state.coordinator.type === "agent" ? state.coordinator.id : null;
  const chain = selectChain(routing, {
    taskType: "analysis", agentId, configModelInherited: true, envDefault: runtime.env.defaultModel
  });
  const result = await complete(runtime, {
    orgId: state.orgId, roomId: state.roomId, agentId, taskType: "analysis",
    refs: chain.refs, routing,
    request: {
      temperature: 0.1,
      maxTokens: 1400,
      responseFormat: { type: "json" },
      system: PLAN_SYSTEM,
      messages: [{ role: "user", content: planPrompt(state) }]
    }
  });
  if (result.provider.kind === "rules" || result.provider.kind === "pybot") return null;
  return parsePlanDraft(result.response.text);
}

/** Usa el modelo si hay un proveedor listo; si no (o si falla), cae al plan determinista. */
export async function defaultPlanProposer(runtime: Runtime, state: PlanWorkState): Promise<PlanProposalResult | null> {
  let modelReady = false;
  try {
    const conns = await orgConnections(runtime, state.orgId);
    modelReady = conns.some((conn) => connectionReady(conn));
  } catch {
    modelReady = false;
  }
  if (modelReady) {
    try {
      const draft = await askModelForPlan(runtime, state);
      if (draft) return { draft, generator: "model" };
    } catch (error) {
      runtime.log.warn?.({ err: error, roomId: state.roomId }, "No pudimos pedir el plan al modelo; usamos la propuesta determinista");
    }
  }
  const draft = proposePlan(state);
  return draft ? { draft, generator: "deterministic" } : null;
}

/**
 * Barrido del pulso: para cada mesa activa con proyecto y tareas, analiza el plan y deja
 * una propuesta pendiente cuando el estado cambió o pasó el período. No aplica nada.
 */
export async function watchPlans(
  runtime: Runtime,
  now = new Date(),
  propose: PlanProposer = defaultPlanProposer
): Promise<number> {
  const projects = await runtime.db.query<{ id: string; org_id: string; room_id: string }>(
    `SELECT p.id, p.org_id, p.room_id
       FROM desk_project p
       JOIN room r ON r.id = p.room_id AND r.archived_at IS NULL
      WHERE p.status = 'activo'
        AND r.always_on_paused = false
        AND EXISTS (SELECT 1 FROM desk_task t WHERE t.project_id = p.id)
      ORDER BY p.created_at
      LIMIT 20`
  );
  let created = 0;
  for (const project of projects) {
    try {
      const state = await loadPlanState(runtime.db, project.org_id, project.room_id, project.id);
      if (!state || state.progress.open === 0) continue;
      const last = state.lastProposal;
      if (last?.status === "pending") continue;
      if (last) {
        const same = last.signature === state.signature;
        // Si una persona descartó esta misma foto del plan, no se repite hasta que algo cambie.
        if (same && last.status === "discarded") continue;
        if (same && now.getTime() - new Date(last.createdAt).getTime() < PLAN_INTERVAL_MS) continue;
      }
      const result = await propose(runtime, state);
      if (!result) continue;
      const actor: Actor = { orgId: state.orgId, principal: { type: state.coordinator.type, id: state.coordinator.id } };
      const stored = await runtime.db.tx(async (q) => {
        const proposal = await storeProposal(q, {
          state, source: "pulse", generator: result.generator, generatedBy: state.coordinator,
          summary: result.draft.summary, reasoning: result.draft.reasoning, changes: result.draft.changes
        });
        if (!proposal) return false;
        await publishDesk(q, actor, state.roomId);
        return true;
      });
      if (stored) created += 1;
    } catch (error) {
      runtime.log.warn?.({ err: error, projectId: project.id }, "No pudimos generar la propuesta de plan");
    }
  }
  return created;
}

/** Análisis manual desde la mesa: siempre genera una propuesta nueva para el proyecto activo. */
export async function analyzeProjectPlan(
  db: Db,
  runtime: Runtime,
  actor: Actor,
  roomId: string,
  projectId: string,
  propose: PlanProposer = defaultPlanProposer
): Promise<{ proposal: PlanProposalView; desk: DeskView }> {
  if (actor.principal.type !== "human") throw forbidden("Sólo una persona puede pedir el análisis del plan.");
  await requireRoomAccess(db, actor, roomId, "write");
  if (!isUuid(projectId)) throw notFound("No encontramos ese proyecto.");
  const state = await loadPlanState(db, actor.orgId, roomId, projectId);
  if (!state) throw notFound("No encontramos ese proyecto en la sala.");
  if (!state.tasks.length) throw badRequest("plan_empty", "El proyecto todavía no tiene tareas para analizar.");
  const result = await propose(runtime, state);
  const desk = await db.tx(async (q) => {
    const proposal = result && await storeProposal(q, {
      state, source: "manual", generator: result.generator, generatedBy: state.coordinator,
      summary: result.draft.summary, reasoning: result.draft.reasoning, changes: result.draft.changes
    });
    if (!proposal) throw badRequest("plan_no_changes", "El plan actual no necesita cambios: no hay una propuesta para mostrar.");
    return publishDesk(q, actor, state.roomId);
  });
  const proposal = desk.pendingProposal;
  if (!proposal) throw badRequest("plan_no_changes", "No quedó una propuesta pendiente para mostrar.");
  return { proposal, desk };
}

/** Un agente (o una persona) propone cambios con la tool de la mesa; no se aplican solos. */
export async function proposePlanFromActor(
  q: Queryable,
  actor: Actor,
  roomId: string,
  input: { summary: string; reasoning: string; changes: unknown[]; projectId?: string }
): Promise<{ proposal: PlanProposalView; desk: DeskView }> {
  const { room } = await requireRoomAccess(q, actor, roomId, "write");
  const projectId = input.projectId ?? (await activeProject(q, room.id))?.id;
  if (!projectId) throw notFound("No hay un proyecto activo en la sala. Abrí uno con una línea «Proyecto: …» o pasá projectId.");
  const state = await loadPlanState(q, actor.orgId, room.id, projectId);
  if (!state) throw notFound("No encontramos ese proyecto en la sala.");
  if (!state.tasks.length) throw badRequest("plan_empty", "El proyecto todavía no tiene tareas para analizar.");
  const name = await principalName(q, actor.principal);
  const proposal = await storeProposal(q, {
    state, source: "agent", generator: "manual",
    generatedBy: { type: actor.principal.type === "agent" ? "agent" : "human", id: actor.principal.id, name },
    summary: input.summary, reasoning: input.reasoning, changes: input.changes
  });
  if (!proposal) {
    throw badRequest("plan_no_changes", "Los cambios propuestos no aplican al estado real de las tareas. Revisá los ids y el estado actual.");
  }
  const desk = await publishDesk(q, actor, room.id);
  return { proposal, desk };
}

export interface ProposalDecision {
  changes?: unknown;
  note?: string;
}

async function renumberProject(q: Queryable, projectId: string, orderedIds: string[]): Promise<void> {
  const rows = await q.query<{ id: string }>(
    "SELECT id FROM desk_task WHERE project_id = $1 ORDER BY sequence, created_at",
    [projectId]
  );
  const known = rows.map((row) => row.id);
  const head = orderedIds.filter((id) => known.includes(id));
  const tail = known.filter((id) => !head.includes(id));
  for (const [index, id] of [...head, ...tail].entries()) {
    await q.query("UPDATE desk_task SET sequence = $2 WHERE id = $1", [id, index + 1]);
  }
}

function appendPlanNote(details: string, line: string): string {
  const base = details.trim();
  return [base, line].filter(Boolean).join("\n").slice(0, 8000);
}

/**
 * Una persona acepta la propuesta: aplica los cambios (o los que editó antes de aceptar)
 * al plan real y la marca aceptada. Sin esta acción, nada se modifica.
 */
export async function acceptPlanProposal(
  q: Queryable,
  actor: Actor,
  roomId: string,
  proposalId: string,
  input: ProposalDecision = {}
): Promise<DeskView> {
  if (!isUuid(proposalId)) throw notFound("No encontramos esa propuesta.");
  await requireRoomAccess(q, actor, roomId, "write");
  if (actor.principal.type !== "human") throw forbidden("Sólo una persona puede aceptar una propuesta de plan.");
  const [row] = await q.query<ProposalRow>(
    `SELECT ${PROPOSAL_COLUMNS} FROM desk_plan_proposal WHERE id = $1 AND room_id = $2 FOR UPDATE`,
    [proposalId, roomId]
  );
  if (!row) throw notFound("No encontramos esa propuesta en la sala.");
  if (row.status === "accepted") return deskSnapshot(q, actor.orgId, roomId);
  if (row.status !== "pending") throw conflict("proposal_not_pending", "Esa propuesta ya no está pendiente: descartala o pedí un análisis nuevo.");
  const state = await loadPlanState(q, actor.orgId, roomId, row.project_id);
  if (!state) throw conflict("proposal_project_gone", "El proyecto de la propuesta ya no está en la mesa.");
  const changes = validatePlanChanges(state, input.changes !== undefined ? input.changes : row.changes);
  if (!changes.length) {
    throw badRequest("plan_no_changes", "No quedó ningún cambio válido para aplicar. Revisá las tareas o descartá la propuesta.");
  }
  const tasks = new Map(state.tasks.map((task) => [task.id, task]));
  let applied = 0;
  for (const change of changes) {
    if (change.kind === "create") {
      await addDeskTask(q, actor, roomId, row.project_id, change.title);
      const [created] = await q.query<{ id: string }>(
        "SELECT id FROM desk_task WHERE project_id = $1 AND stem = $2",
        [row.project_id, taskStem(change.title)]
      );
      if (!created) continue;
      const patch: { owner?: PlanOwnerRef; status?: string } = {};
      if (change.owner) patch.owner = change.owner;
      if (change.status !== "pendiente") patch.status = change.status;
      if (Object.keys(patch).length) await editDeskTask(q, actor, roomId, created.id, patch);
      applied += 1;
      continue;
    }
    if (change.kind === "reorder") {
      await renumberProject(q, row.project_id, change.taskIds);
      applied += 1;
      continue;
    }
    const task = tasks.get(change.taskId);
    if (!task) continue;
    const [current] = await q.query<{ details: string }>("SELECT details FROM desk_task WHERE id = $1", [task.id]);
    const details = current?.details ?? task.details ?? "";
    if (change.kind === "close") {
      await editDeskTask(q, actor, roomId, task.id, {
        status: "listo",
        details: appendPlanNote(details, `Nota: Cerrada al aceptar la propuesta de plan. ${change.reason}`)
      });
      applied += 1;
    } else if (change.kind === "reassign") {
      await editDeskTask(q, actor, roomId, task.id, { owner: change.owner });
      applied += 1;
    } else if (change.kind === "replan") {
      const patch: { status: string; details?: string } = { status: change.status };
      if (change.note) patch.details = appendPlanNote(details, `Nota: Plan aceptado. ${change.note}`);
      await editDeskTask(q, actor, roomId, task.id, patch);
      applied += 1;
    }
  }
  if (!applied) throw conflict("plan_not_applied", "Los cambios ya no aplican al estado actual de las tareas.");
  const decidedName = await principalName(q, actor.principal);
  await q.query(
    `UPDATE desk_plan_proposal
        SET status = 'accepted', changes = $2::jsonb, decision_note = $3,
            decided_by_type = 'human', decided_by_id = $4, decided_by_name = $5, decided_at = now()
      WHERE id = $1`,
    [row.id, json(changes), cleanLine(input.note, 600), actor.principal.id, decidedName]
  );
  return publishDesk(q, actor, roomId);
}

/** Una persona descarta la propuesta: queda registrada y las tareas no cambian. */
export async function discardPlanProposal(
  q: Queryable,
  actor: Actor,
  roomId: string,
  proposalId: string,
  input: { note?: string } = {}
): Promise<DeskView> {
  if (!isUuid(proposalId)) throw notFound("No encontramos esa propuesta.");
  await requireRoomAccess(q, actor, roomId, "write");
  if (actor.principal.type !== "human") throw forbidden("Sólo una persona puede descartar una propuesta de plan.");
  const [row] = await q.query<ProposalRow>(
    `SELECT ${PROPOSAL_COLUMNS} FROM desk_plan_proposal WHERE id = $1 AND room_id = $2 FOR UPDATE`,
    [proposalId, roomId]
  );
  if (!row) throw notFound("No encontramos esa propuesta en la sala.");
  if (row.status === "discarded") return deskSnapshot(q, actor.orgId, roomId);
  if (row.status !== "pending") throw conflict("proposal_not_pending", "Esa propuesta ya no está pendiente.");
  const decidedName = await principalName(q, actor.principal);
  await q.query(
    `UPDATE desk_plan_proposal
        SET status = 'discarded', decision_note = $2,
            decided_by_type = 'human', decided_by_id = $3, decided_by_name = $4, decided_at = now()
      WHERE id = $1`,
    [row.id, cleanLine(input.note, 600), actor.principal.id, decidedName]
  );
  return publishDesk(q, actor, roomId);
}
