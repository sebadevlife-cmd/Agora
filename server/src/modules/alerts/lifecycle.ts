import type { Db } from "../../lib/db.ts";
import type { Actor } from "../../lib/principal.ts";
import { loadAgentConfigs } from "../agents/config.ts";
import { enqueueInbox } from "../always-on/service.ts";
import { type ActiveTask, activeTaskOf, promoteIfEmpty, publishDesk } from "../desk/ownership.ts";
import { getTool } from "../tools/registry.ts";
import { blockAndAlert, raiseAlert, remindAlerts, resolveStale } from "./service.ts";
import { esProyectoEjemplo } from "./fingerprint.ts";

/**
 * Ciclo de vida de la tarea de un agente:
 * - sigue mientras hay avance real;
 * - termina cuando la tarea queda lista (pasa a la siguiente) o el proyecto entero (se cierra solo);
 * - se frena con aviso cuando falta un medio, cuando no avanza dos vueltas o cuando le niegan un paso.
 */

export type ToolCall = { name: string; ok: boolean; code?: string };

/**
 * Vueltas seguidas sin avance (cada una, un despertar entero sin escribir nada) antes de frenar
 * la tarea y avisar. Es el freno de seguridad: las paradas normales son tarea lista, proyecto
 * completo, faltan medios o aprobación. 3 deja leer antes de actuar sin girar en círculo.
 */
export const STUCK_AFTER = 5;
/** Tope de continuaciones automáticas por agente y sala cada 2 horas. */
export const CONTINUE_CAP = 12;
/** Los despertares que vienen de la mesa: sólo ésos cuentan vueltas. */
export const TASK_WAKES = new Set(["Tu tarea", "Seguir tarea"]);

const READ_VERB = /^(?:read|get|list|find|search|fetch|recall|peek|view|status|health|query|describe|inspect|check|show|server_read)/;
// Anotar, conversar, descubrir o verificar no es avance: no deja nada cambiado.
const NOT_PROGRESS = /^(?:desk\.update_task|desk\.find_tasks|session\.|timer\.|memory\.|inbox\.|room\.post_message|tools\.|code\.|knowledge\.|local\.check|sandbox\.run)/;

/** Una herramienta registrada que cambió algo (no leer, no anotar, no verificar). */
export function isProgressCall(call: ToolCall): boolean {
  if (!call.ok || NOT_PROGRESS.test(call.name)) return false;
  const risk = getTool(call.name)?.risk;
  if (!risk || risk === "read") return false;
  const verb = call.name.split(".").pop() ?? call.name;
  return !READ_VERB.test(verb) && !verb.includes("_read");
}

export interface MissingMeans {
  tool: string | null;
  code: string;
  means: string | null;
  needed: string;
  delegable: boolean;
}

const toolLabel = (id: string) => getTool(id)?.name ?? id;

/** Qué le falta al agente, según los errores reales de sus herramientas (o lo que dice no tener). */
export function missingMeans(calls: ToolCall[], text: string): MissingMeans | null {
  const failed = calls.filter((call, index) => !call.ok && call.code
    && !calls.slice(index + 1).some((later) => later.ok && later.name === call.name));
  for (const call of failed) {
    const label = toolLabel(call.name);
    const means = `tool:${call.name}`;
    switch (call.code) {
      case "repo_required":
        return { tool: call.name, code: call.code, means, delegable: false, needed: `Falta indicar el repositorio para ${label}. Se configura en las herramientas de GitHub de la sala.` };
      case "github_not_connected":
      case "gh_missing":
        return { tool: call.name, code: call.code, means, delegable: false, needed: `GitHub no está conectado. Conectalo en Conectores para que ${label} funcione.` };
      case "connector_forbidden":
        return { tool: call.name, code: call.code, means, delegable: false, needed: `La credencial que usa ${label} no tiene permiso para esta acción. Cargá en Conectores una credencial con permiso; al guardarla, la tarea sigue sola.` };
      case "connector_not_configured":
      case "n8n_unconfigured":
      case "ssh_unconfigured":
        return { tool: call.name, code: call.code, means, delegable: false, needed: `Falta la credencial que usa ${label}. Cargala en Conectores y la tarea sigue sola.` };
      case "google_not_connected":
      case "google_scope_missing":
      case "google_reconnect_required":
      case "google_delegate_missing":
        return { tool: call.name, code: call.code, means, delegable: false, needed: `Reconectá Google con los permisos que pide ${label}.` };
      case "tool_disabled":
        return { tool: call.name, code: call.code, means, delegable: false, needed: `Habilitá ${label} en las herramientas de la sala.` };
      case "tool_not_assigned":
      case "role_forbidden":
      case "capability_denied":
        return { tool: call.name, code: call.code, means, delegable: true, needed: `Asignale ${label} a este agente o pasá la tarea a quien la tenga.` };
    }
  }
  const wrote = calls.some(isProgressCall);
  if (!wrote && /no tengo (?:las? |acceso a |permisos? (?:para|de) |escritura\b|rama\b)?(?:herramientas?|credencial(?:es)?|acceso|permisos?|escritura|rama)|no puedo aplicar|me falta(?:n)? (?:la |las |el )?(?:credencial|herramienta|acceso|permiso)/i.test(text)) {
    const toolMatch = text.match(/\b(?:github|desk|ops|local|deploy|sandbox|aifactory|artifact)\.[a-z_]+\b/i)?.[0] ?? null;
    const areaMatch = text.match(/(?:herramientas? de [^\n.,;]{3,40}|escritura (?:de|en) [^\n.,;]{3,30}|permisos? (?:de|para) [^\n.,;]{3,30})/i)?.[0] ?? null;
    const detail = toolMatch ?? areaMatch;
    return {
      tool: toolMatch,
      code: "said_missing",
      means: toolMatch ? `tool:${toolMatch}` : null,
      delegable: false,
      needed: detail ? `Habilitale «${detail}» a este agente en la sala, o reasigná la tarea.` : "Revisá qué herramienta o acceso pide el agente en la sala y dáselo, o reasigná la tarea."
    };
  }
  return null;
}

/** Otro agente de la sala que sí tiene la herramienta. */
async function holderOf(db: Db, orgId: string, roomId: string, agentId: string, toolId: string): Promise<{ id: string; name: string } | null> {
  const members = await db.query<{ id: string; name: string }>(
    `SELECT a.id, a.name FROM room_membership m JOIN agent a ON a.id = m.principal_id AND a.archived_at IS NULL
      WHERE m.room_id = $1 AND m.principal_type = 'agent' AND a.id <> $2`,
    [roomId, agentId]
  );
  if (!members.length) return null;
  const configs = await loadAgentConfigs(db, orgId, roomId, members.map((member) => member.id), "");
  return members.find((member) => configs.get(member.id)?.config.toolIds.includes(toolId)) ?? null;
}

/**
 * Faltan medios: primero se delega el paso a quien tenga la herramienta; si nadie la tiene
 * (o ya se delegó y volvió a fallar), la tarea se frena y se avisa a la persona.
 */
export async function handleMissingMeans(db: Db, input: { orgId: string; roomId: string; agentId: string; calls: ToolCall[]; text: string; allowDelegation?: boolean }): Promise<"none" | "delegated" | "blocked" | "alerted"> {
  const missing = missingMeans(input.calls, input.text);
  if (!missing) return "none";
  const task = await activeTaskOf(db, input.roomId, input.agentId);
  const agent: Actor = { orgId: input.orgId, principal: { type: "agent", id: input.agentId } };
  if (input.allowDelegation !== false && task && missing.delegable && missing.tool) {
    const holder = await holderOf(db, input.orgId, input.roomId, input.agentId, missing.tool);
    if (holder) {
      const saved = await enqueueInbox(db, agent, input.roomId, holder.id, {
        source: "message",
        summary: "Parte delegada",
        detail: `Te paso un paso de la tarea «${task.title}»: necesita ${toolLabel(missing.tool)}, que yo no tengo. Hacelo vos y dejá en la sala «Avance: tarea «${task.title}» — …» con lo que hiciste.`,
        idempotencyKey: `delegate:${task.id}:${missing.tool}`
      });
      if (saved.created) return "delegated";
    }
  }
  const [agentRow] = await db.query<{ name: string }>("SELECT name FROM agent WHERE id = $1", [input.agentId]);
  const agentName = agentRow?.name ?? "El agente";
  const reason = missing.tool
    ? `${agentName} necesita ${toolLabel(missing.tool)} para seguir, pero no está disponible.`
    : `${agentName} no tiene la herramienta o el acceso para seguir.`;
  if (task) {
    await blockAndAlert(db, {
      orgId: input.orgId, roomId: input.roomId, agentId: input.agentId, task,
      kind: "missing_means", reason, needed: missing.needed, means: missing.means
    });
    return "blocked";
  }
  await raiseAlert(db, {
    orgId: input.orgId, roomId: input.roomId, kind: "missing_means", agentId: input.agentId,
    title: missing.tool ? `Falta ${toolLabel(missing.tool)}` : "Falta una herramienta o acceso",
    reason, needed: missing.needed, means: missing.means,
    dedupeKey: `missing_means:${input.agentId}:${missing.means ?? missing.code}`
  });
  return "alerted";
}

/**
 * Después de una vuelta despertada por la mesa: con avance, sigue enseguida (o pasa a la tarea
 * siguiente); sin avance, suma una vuelta en vano y a la segunda frena la tarea con aviso.
 */
export async function afterTaskTurn(db: Db, input: {
  orgId: string; roomId: string; agentId: string; jobId: string; before: ActiveTask; calls: ToolCall[];
}): Promise<"continue" | "next" | "done" | "idle" | "stuck" | "paused"> {
  const { before } = input;
  const [after] = await db.query<{ status: string; idle_turns: number }>(
    "SELECT status, idle_turns FROM desk_task WHERE id = $1",
    [before.id]
  );
  const agent: Actor = { orgId: input.orgId, principal: { type: "agent", id: input.agentId } };
  const proceed = async (task: ActiveTask, detail: string) => {
    const [recent] = await db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM agent_inbox
        WHERE room_id = $1 AND agent_id = $2 AND summary = 'Seguir tarea' AND created_at >= now() - interval '2 hours'`,
      [input.roomId, input.agentId]
    );
    if ((recent?.n ?? 0) >= CONTINUE_CAP) return false;
    const saved = await enqueueInbox(db, agent, input.roomId, input.agentId, {
      source: "schedule", summary: "Seguir tarea", detail: detail.replace("{title}", task.title), idempotencyKey: `continue:${input.jobId}`
    });
    return saved.created;
  };
  if (!after) return "done";
  if (after.status === "bloqueado") return "paused";
  if (after.status === "listo" || after.status === "en revision") {
    if (after.status === "en revision") {
      await raiseAlert(db, {
        orgId: input.orgId,
        roomId: input.roomId,
        kind: "stuck",
        agentId: input.agentId,
        taskId: before.id,
        title: `En revisión: ${before.title}`,
        reason: "La tarea quedó en revisión esperando tu aprobación.",
        needed: "Revisala: si está bien, marcala como lista. Si falta algo, devolvela al agente.",
        dedupeKey: `review:${before.id}`
      });
    }
    // Si con esta tarea quedó todo Listo, cerramos el proyecto ya y subimos el siguiente en espera.
    if (after.status === "listo") await closeFinishedProjects(db);
    const next = await activeTaskOf(db, input.roomId, input.agentId);
    if (!next) return "done";
    await proceed(next, "Terminaste la tarea anterior. Tu próxima tarea es «{title}»: arrancala ya, paso a paso, actuando directo sin pedir confirmación al usuario, hasta dejarla lista o bloqueada.");
    return "next";
  }
  const moved = after.status !== before.status;
  if (moved || input.calls.some(isProgressCall)) {
    await db.query("UPDATE desk_task SET idle_turns = 0 WHERE id = $1", [before.id]);
    await proceed(before, "Seguís con «{title}». Si ya leíste el código en la vuelta previa, NO vuelvas a releer: pasá directo a github.create_branch + github.commit_files + github.open_pr. Hacé el siguiente paso concreto (un cambio real, no un resumen) actuando directo sin pedir confirmación al usuario. Cuando quede lista, marcala con desk.update_task. Si te falta una herramienta o credencial que otro especialista tiene, delegale la tarea con desk.update_task; si nadie la tiene, decí cuál falta.");
    return "continue";
  }
  const bump = input.calls.length === 0 ? 2 : 1;
  const [counted] = await db.query<{ idle_turns: number }>(
    "UPDATE desk_task SET idle_turns = idle_turns + $2 WHERE id = $1 RETURNING idle_turns",
    [before.id, bump]
  );
  if ((counted?.idle_turns ?? 0) < STUCK_AFTER) return "idle";
  const used = [...new Set(input.calls.map((call) => call.name))].slice(0, 6).join(", ");
  await blockAndAlert(db, {
    orgId: input.orgId, roomId: input.roomId, agentId: input.agentId, task: before, kind: "stuck",
    reason: `${STUCK_AFTER} vueltas seguidas sin un cambio real${used ? ` (usó ${used})` : ""}.`,
    needed: "Mirá la tarea: podés reintentarla, reasignarla o partirla en pasos más chicos."
  });
  return "stuck";
}

/** Proyectos con todas sus tareas listas: se cierran solos y dejan un aviso con el resumen. */
export async function closeFinishedProjects(db: Db): Promise<number> {
  const projects = await db.query<{
    id: string; room_id: string; org_id: string; title: string;
    coordinator_type: string | null; coordinator_id: string | null; last_agent: string | null;
  }>(
    `SELECT p.id, p.room_id, r.org_id, p.title, p.coordinator_type, p.coordinator_id,
            (SELECT t.owner_id FROM desk_task t WHERE t.project_id = p.id AND t.owner_type = 'agent'
              ORDER BY t.updated_at DESC LIMIT 1) AS last_agent
       FROM desk_project p
       JOIN room r ON r.id = p.room_id AND r.archived_at IS NULL
      WHERE p.status = 'activo'
        AND EXISTS (SELECT 1 FROM desk_task t WHERE t.project_id = p.id)
        AND NOT EXISTS (SELECT 1 FROM desk_task t WHERE t.project_id = p.id AND t.status <> 'listo')
      LIMIT 20`
  );
  let closed = 0;
  for (const project of projects) {
    const agentId = project.coordinator_type === "agent" ? project.coordinator_id : project.last_agent;
    const actor: Actor = {
      orgId: project.org_id,
      principal: agentId ? { type: "agent", id: agentId } : { type: (project.coordinator_type ?? "human") as "human" | "agent", id: project.coordinator_id ?? project.id }
    };
    const tasks = await db.query<{ title: string }>("SELECT title FROM desk_task WHERE project_id = $1 ORDER BY sequence, created_at", [project.id]);
    const changed = await db.tx(async (q) => {
      const rows = await q.query("UPDATE desk_project SET status = 'listo' WHERE id = $1 AND status = 'activo' RETURNING id", [project.id]);
      if (rows.length) {
        // El siguiente proyecto en espera sube a activo: el trabajo de la sala no queda parado.
        await promoteIfEmpty(q, project.room_id);
        await publishDesk(q, actor, project.room_id);
      }
      return rows.length > 0;
    });
    if (!changed) continue;
    closed += 1;
    // Un proyecto de ejemplo o prueba no genera aviso de cierre: se agrupa y se cierra.
    if (esProyectoEjemplo(project.title)) continue;
    const list = tasks.map((task) => `· ${task.title}`).join("\n");
    await raiseAlert(db, {
      orgId: project.org_id, roomId: project.room_id, kind: "project_done", severity: "info",
      projectId: project.id, agentId, title: project.title,
      reason: `Quedaron listas ${tasks.length} ${tasks.length === 1 ? "tarea" : "tareas"}:\n${list}`.slice(0, 1200),
      needed: "Revisá el resultado. Si falta algo, reabrí el proyecto en la mesa y sumá la tarea.",
      dedupeKey: `project_done:${project.id}`
    });
  }
  return closed;
}

/** Tareas que esperan revisión humana: un aviso por cada vez que llegan a «en revision». */
export async function reviewAlerts(db: Db): Promise<number> {
  const tasks = await db.query<{
    id: string; title: string; project_id: string; room_id: string; org_id: string;
    owner_type: string | null; owner_id: string | null; coordinator_type: string | null; coordinator_id: string | null;
  }>(
    `SELECT t.id, t.title, t.project_id, t.room_id, r.org_id, t.owner_type, t.owner_id, p.coordinator_type, p.coordinator_id
       FROM desk_task t
       JOIN desk_project p ON p.id = t.project_id AND p.status = 'activo'
       JOIN room r ON r.id = t.room_id AND r.archived_at IS NULL
      WHERE t.status = 'en revision'
        AND NOT EXISTS (SELECT 1 FROM alert a WHERE a.task_id = t.id AND a.kind = 'review' AND a.created_at >= t.updated_at)
      LIMIT 20`
  );
  for (const task of tasks) {
    const agentId = task.owner_type === "agent" ? task.owner_id : task.coordinator_type === "agent" ? task.coordinator_id : null;
    await raiseAlert(db, {
      orgId: task.org_id, roomId: task.room_id, kind: "review", taskId: task.id, projectId: task.project_id, agentId,
      title: task.title, reason: "La tarea quedó en revisión.",
      needed: "Revisala: si está bien, marcala como lista. Si falta algo, devolvela al agente.",
      dedupeKey: `review:${task.id}`
    });
  }
  return tasks.length;
}

/** La pasada del centinela sobre los avisos: limpia los que ya no aplican, cierra, pide revisión y recuerda. */
export async function sweepAlerts(db: Db, now = new Date()): Promise<void> {
  await resolveStale(db);
  await closeFinishedProjects(db);
  await reviewAlerts(db);
  await remindAlerts(db, now);
}
