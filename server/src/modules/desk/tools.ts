import { z } from "zod";
import { requireRoomAccess } from "../../lib/access.ts";
import { conflict, forbidden, notFound } from "../../lib/errors.ts";
import { emit } from "../../lib/outbox.ts";
import { registerTool } from "../tools/registry.ts";
import { deskSnapshot } from "./ownership.ts";

registerTool({
  id: "desk.find_tasks",
  name: "Buscar tareas en la mesa",
  description: "Devuelve los proyectos y los identificadores de tareas de esta sala. Si hay varias coincidencias, pedí precisión antes de mover una.",
  category: "desk", risk: "read", defaultEnabled: false,
  input: z.object({ query: z.string().trim().min(1).max(160) }).strict(),
  async handler({ query }, ctx) {
    const [projects, tasks] = await Promise.all([
      ctx.db.query(`SELECT id,title,status FROM desk_project
        WHERE org_id=$1 AND room_id=$2 AND status<>'archivado' ORDER BY created_at DESC LIMIT 100`, [ctx.actor.orgId, ctx.roomId]),
      ctx.db.query(`SELECT t.id,t.title,t.project_id AS "projectId",t.parent_id AS "parentId",t.status
        FROM desk_task t JOIN desk_project p ON p.id=t.project_id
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
