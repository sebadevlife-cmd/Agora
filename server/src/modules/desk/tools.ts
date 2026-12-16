import { z } from "zod";
import { requireRoomAccess } from "../../lib/access.ts";
import { badRequest, conflict, forbidden, notFound } from "../../lib/errors.ts";
import type { Principal } from "../../lib/principal.ts";
import { emit } from "../../lib/outbox.ts";
import { registerTool, type ToolContext } from "../tools/registry.ts";
import { confirmAssignment } from "../always-on/delegation.ts";
import { activeProject, addDeskTask, deskSnapshot, editDeskTask, taskStem } from "./ownership.ts";
import { proposePlanFromActor } from "./plan.ts";

registerTool({
  id: "desk.find_tasks",
  name: "Buscar tareas en la mesa",
  description: "Devuelve los proyectos, las tareas con su estado y responsable, y sus identificadores en esta sala. Si hay varias coincidencias, pedí precisión antes de mover una.",
  category: "desk", risk: "read",
  input: z.object({ query: z.string().trim().min(1).max(160) }).strict(),
  async handler({ query }, ctx) {
    const [projects, tasks] = await Promise.all([
      ctx.db.query(`SELECT id,title,status FROM desk_project
        WHERE org_id=$1 AND room_id=$2 AND status<>'archivado' ORDER BY created_at DESC LIMIT 100`, [ctx.actor.orgId, ctx.roomId]),
      ctx.db.query(`SELECT t.id,t.title,t.project_id AS "projectId",t.parent_id AS "parentId",t.status,
          COALESCE(a.name,u.name) AS owner
        FROM desk_task t JOIN desk_project p ON p.id=t.project_id
        LEFT JOIN agent a ON t.owner_type='agent' AND a.id=t.owner_id
        LEFT JOIN app_user u ON t.owner_type='human' AND u.id=t.owner_id
        WHERE p.org_id=$1 AND p.room_id=$2 AND t.room_id=p.room_id AND p.status<>'archivado'
          AND strpos(lower(t.title),lower($3))>0 ORDER BY t.created_at DESC LIMIT 30`, [ctx.actor.orgId, ctx.roomId, query])
    ]);
    return { data: { projects, tasks }, summary: `Encontré ${tasks.length} tareas que coinciden.` };
  }
});

registerTool({
  id: "desk.move_task",
  name: "Mover una tarea a otro proyecto",
  description: "Mueve una tarea existente y sus subtareas dentro de la sala. Obtené los tres IDs con desk.find_tasks. Conserva estado y responsable. No crea una copia.",
  category: "desk", risk: "write", defaultEnabled: false,
  input: z.object({ taskId: z.string().uuid(), sourceProjectId: z.string().uuid(), destinationProjectId: z.string().uuid() }).strict(),
  async handler({ taskId, sourceProjectId, destinationProjectId }, ctx) {
    await requireRoomAccess(ctx.db, ctx.actor, ctx.roomId, "write");
    if (ctx.actor.principal.type === "agent" && (!Array.isArray(ctx.config.allowedAgentIds) ||
        !ctx.config.allowedAgentIds.includes(ctx.actor.principal.id))) {
      throw forbidden("Este agente no tiene permiso para mover tareas de la sala.");
    }
    if (sourceProjectId === destinationProjectId) throw conflict("desk_same_project", "Elegí otro proyecto de destino.");
    const projects = await ctx.db.query<{ id: string; title: string }>(
      `SELECT id,title FROM desk_project WHERE org_id=$1 AND room_id=$2 AND id=ANY($3::uuid[])
        AND status<>'archivado' ORDER BY id FOR UPDATE`, [ctx.actor.orgId, ctx.roomId, [sourceProjectId, destinationProjectId]]);
    if (projects.length !== 2) throw notFound("No encontramos ambos proyectos en esta sala.");
    const destination = projects.find(project => project.id === destinationProjectId)!;
    const tasks = await ctx.db.query<{ id: string; project_id: string; parent_id: string | null; title: string; stem: string }>(
      `SELECT id,project_id,parent_id,title,stem FROM desk_task WHERE room_id=$1 AND project_id=ANY($2::uuid[]) FOR UPDATE`,
      [ctx.roomId, [sourceProjectId, destinationProjectId]]);
    const task = tasks.find(item => item.id === taskId);
    if (!task) throw notFound("No encontramos la tarea en los proyectos indicados.");
    if (task.project_id === destinationProjectId) return {
      data: { taskId, destinationProjectId, moved: false }, summary: `«${task.title}» ya está en «${destination.title}».`
    };
    if (task.parent_id) throw conflict("desk_move_parent", "La tarea tiene una tarea principal. Mové la principal junto con sus subtareas.");
    const moving = new Set([task.id]);
    for (const id of moving) {
      for (const child of tasks) if (child.parent_id === id && child.project_id === sourceProjectId) moving.add(child.id);
    }
    const stems = new Set(tasks.filter(item => moving.has(item.id)).map(item => item.stem));
    if (tasks.some(item => item.project_id === destinationProjectId && stems.has(item.stem))) {
      throw conflict("desk_duplicate_task", "El destino ya tiene una tarea equivalente. Revisá qué versión querés conservar.");
    }
    await ctx.db.query("UPDATE desk_task SET project_id=$1 WHERE room_id=$2 AND id=ANY($3::uuid[])",
      [destinationProjectId, ctx.roomId, [...moving]]);
    const desk = await deskSnapshot(ctx.db, ctx.actor.orgId, ctx.roomId);
    await emit(ctx.db, { orgId: ctx.actor.orgId, roomId: ctx.roomId, type: "desk.updated",
      payload: { desk, moved: { taskId, sourceProjectId, destinationProjectId } }, actor: ctx.actor.principal });
    return { data: { taskId, sourceProjectId, destinationProjectId, moved: true, taskCount: moving.size },
      summary: `Moví «${task.title}» a «${destination.title}».` };
  }
});

const fold = (text: string) => text.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").trim();
const SELF = new Set(["yo", "vos", "me", "mi", "self"]);
const NOBODY = new Set(["nadie", "ninguno", "sin responsable", "none"]);

/** «yo», el nombre o el slug de un agente de la sala, o el nombre de una persona de la sala. */
async function resolveOwner(ctx: ToolContext, value: string): Promise<Principal | null> {
  const wanted = fold(value).replace(/^@/, "");
  if (NOBODY.has(wanted)) return null;
  if (SELF.has(wanted)) return ctx.actor.principal;
  const members = await ctx.db.query<{ type: "human" | "agent"; id: string; name: string; slug: string | null }>(
    `SELECT 'agent' AS type, a.id, a.name, a.slug FROM room_membership m
       JOIN agent a ON a.id = m.principal_id AND a.archived_at IS NULL
      WHERE m.room_id = $1 AND m.principal_type = 'agent'
     UNION ALL
     SELECT 'human' AS type, u.id, u.name, NULL AS slug FROM room_membership m
       JOIN app_user u ON u.id = m.principal_id AND u.disabled_at IS NULL
      WHERE m.room_id = $1 AND m.principal_type = 'human'`,
    [ctx.roomId]
  );
  const match = members.find(member => fold(member.name) === wanted || (member.slug && fold(member.slug) === wanted))
    ?? members.find(member => fold(member.name).split(/\s+/)[0] === wanted);
  if (!match) {
    throw badRequest("owner", `No hay nadie llamado «${value}» en la sala. Opciones: yo, nadie, ${members.map(member => member.name).join(", ")}.`);
  }
  return { type: match.type, id: match.id };
}


registerTool({
  id: "desk.add_task",
  name: "Agregar una tarea a la mesa",
  description: "Crea una tarea en un proyecto de la sala (por defecto, el proyecto activo) y la asigna. owner: «yo», el nombre de un agente o persona de la sala, o «nadie». Sin owner, queda a cargo del especialista de la skill o de quien la crea.",
  category: "desk", risk: "write",
  input: z.object({
    title: z.string().trim().min(3).max(220),
    projectId: z.string().uuid().optional(),
    owner: z.string().trim().min(1).max(120).optional(),
    status: z.enum(["pendiente", "en curso"]).default("pendiente")
  }).strict(),
  async handler({ title, projectId, owner, status }, ctx) {
    const [existing] = await ctx.db.query<{ id: string; project_id: string }>(
      "SELECT id, project_id FROM desk_task WHERE room_id = $1 AND stem = $2 AND status <> 'listo' LIMIT 1",
      [ctx.roomId, taskStem(title)]
    );
    if (existing) {
      return { data: { taskId: existing.id, projectId: existing.project_id, duplicate: true }, summary: `Ya existe una tarea abierta similar («${title}») en la mesa.` };
    }
    const project = projectId ?? (await activeProject(ctx.db, ctx.roomId))?.id;
    if (!project) throw notFound("No hay un proyecto activo en la sala. Abrí uno con una línea «Proyecto: …» o pasá projectId.");
    await addDeskTask(ctx.db, ctx.actor, ctx.roomId, project, title);
    const [task] = await ctx.db.query<{ id: string; owner_type: "human" | "agent" | null; owner_id: string | null }>(
      "SELECT id, owner_type, owner_id FROM desk_task WHERE project_id = $1 AND stem = $2", [project, taskStem(title)]);
    const patch: { status?: string; owner?: Principal | null } = {};
    if (status !== "pendiente") patch.status = status;
    const assigned = owner ? await resolveOwner(ctx, owner) : null;
    if (assigned) patch.owner = assigned;
    if (Object.keys(patch).length) await editDeskTask(ctx.db, ctx.actor, ctx.roomId, task!.id, patch);
    const previous = task!.owner_type && task!.owner_id ? { type: task!.owner_type, id: task!.owner_id } as Principal : null;
    const outcome = ctx.actor.principal.type === "agent" && assigned
      ? await confirmAssignment(ctx, { taskId: task!.id, projectId: project, title, previousOwner: previous, owner: assigned })
      : null;
    return {
      data: {
        taskId: task!.id, projectId: project,
        assignedTo: outcome?.ownerName ?? null,
        woke: outcome?.woke ?? false,
        reassignedTo: outcome?.reassignedTo ?? null,
        escalated: outcome?.escalated ?? false
      },
      summary: `Agregué «${title}» a la mesa.${outcome ? ` ${outcome.confirmation}` : ""}`
    };
  }
});

registerTool({
  id: "desk.update_task",
  name: "Actualizar una tarea de la mesa",
  description: "Cambia el estado, el responsable o el título de una tarea (IDs con desk.find_tasks). owner: «yo» para tomarla, el nombre de otro agente o persona de la sala para asignarla, o «nadie». Para marcarla listo, pasá evidence: el PR, el commit, el artefacto o la salida de herramienta que lo prueba.",
  category: "desk", risk: "write",
  input: z.object({
    taskId: z.string().uuid(),
    status: z.enum(["pendiente", "en curso", "en revision", "bloqueado", "listo"]).optional(),
    owner: z.string().trim().min(1).max(120).optional(),
    title: z.string().trim().min(3).max(220).optional(),
    evidence: z.string().trim().max(600).optional(),
    note: z.string().trim().max(600).optional()
  }).strict(),
  async handler({ taskId, status, owner, title, evidence, note }, ctx) {
    const [task] = await ctx.db.query<{
      title: string; details: string | null; project_id: string;
      owner_type: "human" | "agent" | null; owner_id: string | null;
    }>(
      "SELECT title, details, project_id, owner_type, owner_id FROM desk_task WHERE id = $1 AND room_id = $2", [taskId, ctx.roomId]);
    if (!task) throw notFound("No encontramos esa tarea en la sala.");
    if (status === "listo" && ctx.actor.principal.type === "agent" && (evidence ?? "").length < 8) {
      throw badRequest("evidence", "Para marcarla listo hace falta evidencia concreta: el PR, el commit, el artefacto o la salida de la herramienta. Si todavía no la hay, dejala en curso o en revision.");
    }
    if (status === "listo") {
      const [open] = await ctx.db.query("SELECT 1 FROM desk_task WHERE parent_id = $1 AND status <> 'listo' LIMIT 1", [taskId]);
      if (open) throw conflict("desk_open_children", "Tiene subtareas abiertas. Cerralas primero.");
    }
    const lines = [evidence ? `Evidencia: ${evidence}` : "", note ? `Nota: ${note}` : ""].filter(Boolean);
    const patch: { status?: string; owner?: Principal | null; title?: string; details?: string } = {};
    if (status) patch.status = status;
    if (title) patch.title = title;
    const assigned = owner ? await resolveOwner(ctx, owner) : undefined;
    if (assigned !== undefined) patch.owner = assigned;
    if (lines.length) patch.details = [task.details?.trim(), ...lines].filter(Boolean).join("\n");
    if (!Object.keys(patch).length) throw badRequest("status", "No pediste ningún cambio.");
    await editDeskTask(ctx.db, ctx.actor, ctx.roomId, taskId, patch);
    const previous = task.owner_type && task.owner_id ? { type: task.owner_type, id: task.owner_id } as Principal : null;
    const outcome = ctx.actor.principal.type === "agent" && assigned !== undefined
      ? await confirmAssignment(ctx, {
        taskId, projectId: task.project_id, title: title ?? task.title, previousOwner: previous, owner: assigned
      })
      : null;
    const [current] = await ctx.db.query<{ project: string; owner: string | null; status: string }>(
      `SELECT p.title AS project, COALESCE(a.name, u.name) AS owner, t.status
         FROM desk_task t JOIN desk_project p ON p.id = t.project_id
         LEFT JOIN agent a ON t.owner_type = 'agent' AND a.id = t.owner_id
         LEFT JOIN app_user u ON t.owner_type = 'human' AND u.id = t.owner_id
        WHERE t.id = $1 AND t.room_id = $2`,
      [taskId, ctx.roomId]
    );
    const taskTitle = title ?? task.title;
    const parts = [current?.status && `estado ${current.status}`, current?.owner && `responsable ${current.owner}`, title && "título nuevo"].filter(Boolean).join(", ");
    return {
      data: {
        taskId, status: current?.status ?? status ?? null, owner: owner ?? null,
        taskTitle, projectTitle: current?.project ?? null,
        ownerName: outcome?.ownerName ?? current?.owner ?? null,
        assignedTo: outcome?.ownerName ?? null,
        woke: outcome?.woke ?? false,
        reassignedTo: outcome?.reassignedTo ?? null,
        escalated: outcome?.escalated ?? false
      },
      summary: `Actualicé «${taskTitle}»${parts ? `: ${parts}` : ""}.${outcome ? ` ${outcome.confirmation}` : ""}`
    };
  }
});

registerTool({
  id: "desk.progress",
  name: "Ver el avance de la mesa",
  description: "Devuelve el avance del proyecto activo (tareas listas sobre el total, bloqueos), los cambios de plan aplicados y la propuesta de rediseño pendiente, si hay.",
  category: "desk", risk: "read",
  input: z.object({}).strict(),
  async handler(_input, ctx) {
    const desk = await deskSnapshot(ctx.db, ctx.actor.orgId, ctx.roomId);
    const p = desk.progress;
    const pending = desk.pendingProposal;
    const data = {
      project: desk.project ? { id: desk.project.id, title: desk.project.title } : null,
      progress: p,
      pendingProposal: pending
        ? {
          id: pending.id, summary: pending.summary, generatedBy: pending.generatedBy, createdAt: pending.createdAt,
          generator: pending.generator, changeCount: pending.changes.length
        }
        : null,
      recentProposals: desk.planProposals.map((proposal) => ({
        id: proposal.id, status: proposal.status, summary: proposal.summary,
        decidedBy: proposal.decidedBy, decidedAt: proposal.decidedAt, changeCount: proposal.changes.length
      }))
    };
    const parts = [
      `Avance: ${p.done} de ${p.total} tareas listas`,
      p.blocked ? `${p.blocked} bloqueada(s)` : "",
      `${p.planChanges} cambio(s) de plan aplicados`
    ].filter(Boolean).join(", ");
    const pendingText = pending ? ` Hay una propuesta de plan pendiente de una persona: «${pending.summary}».` : "";
    return { data, summary: `${parts}.${pendingText}` };
  }
});

registerTool({
  id: "desk.propose_plan",
  name: "Proponer un rediseño del plan",
  description: "Crea una propuesta de rediseño para el proyecto activo (o projectId): crear, cerrar, reasignar, replanificar o reordenar tareas, con el motivo y la evidencia del estado real. La propuesta queda visible en la mesa y recién una persona la acepta, la edita o la descarta; sin eso no cambia ninguna tarea.",
  category: "desk", risk: "write",
  input: z.object({
    summary: z.string().trim().min(3).max(800),
    reasoning: z.string().trim().min(3).max(4000),
    projectId: z.string().uuid().optional(),
    changes: z.array(z.record(z.string(), z.unknown())).min(1).max(20)
  }).strict(),
  async handler(input, ctx) {
    const { proposal } = await proposePlanFromActor(ctx.db, ctx.actor, ctx.roomId, input);
    return {
      data: {
        proposalId: proposal.id,
        summary: proposal.summary,
        changes: proposal.changes.length,
        status: proposal.status,
        generatedBy: proposal.generatedBy,
        createdAt: proposal.createdAt
      },
      summary: `Dejé la propuesta de plan «${proposal.summary}» para que una persona la acepte, la edite o la descarte. Todavía no cambió ninguna tarea.`
    };
  }
});
