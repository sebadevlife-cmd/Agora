import { z } from "zod";
import "./tools.ts";
import { requireRoomAccess } from "../../lib/access.ts";
import { actorOf } from "../../lib/auth.ts";
import { defineModule } from "../../lib/module.ts";
import { registerContextProvider } from "../agents/context.ts";
import { runtimeOf } from "../jobs/runtime.ts";
import { activateDeskProject, addDeskTask, deskSnapshot, editDeskTask, removeDeskProject, renameDeskProject } from "./ownership.ts";
import { acceptPlanProposal, analyzeProjectPlan, discardPlanProposal } from "./plan.ts";

registerContextProvider({
  name: "desk",
  order: 120,
  async provide({ db, room, agent }) {
    const desk = await deskSnapshot(db, room.org_id, room.id);
    if (!desk.project) return null;
    const mine = desk.tasks.filter((task) => task.owner?.type === "agent" && task.owner.id === agent.id && task.status !== "listo");
    const active = mine[0];
    const lines = [
      `Proyecto activo: «${desk.project.title}». Coordinador: ${desk.project.coordinator.name}.`,
      "La conversación se refiere a este proyecto, salvo que la persona nombre otro.",
      "Si nombran un proyecto que no está en la mesa, escribí una línea «Proyecto: título». Sin esa línea no queda registrado.",
      "No podés borrar un proyecto ni decir que lo sacaste. Lo borra la persona, con «borremos este proyecto» o «borremos el proyecto de …».",
      "Solo el responsable de una tarea la sigue y la cierra. No tomes una tarea de otra skill.",
      "Si la tuya necesita otra skill, pedí partirla: la parte nueva queda a cargo del especialista, no tuya.",
      "Si tenés varias, terminá la primera antes de abrir la siguiente."
    ];
    if (desk.project.coordinator.type === "agent" && desk.project.coordinator.id === agent.id) {
      lines.push("Coordinás el proyecto. No ejecutes las tareas de los especialistas: invoçalos y anotá el estado.");
    }
    const progress = desk.progress;
    lines.push(`Avance del proyecto: ${progress.done} de ${progress.total} tareas listas${progress.blocked ? `, ${progress.blocked} bloqueada(s)` : ""}${progress.inProgress ? `, ${progress.inProgress} en curso` : ""}; ${progress.planChanges} cambio(s) de plan aplicados.`);
    lines.push("Podés proponer un rediseño del plan con desk.propose_plan: queda visible en la mesa y nada cambia hasta que una persona lo acepte. Consultá el avance con desk.progress.");
    if (desk.pendingProposal) {
      lines.push(`Hay una propuesta de plan pendiente de una persona: «${desk.pendingProposal.summary}» (la hizo ${desk.pendingProposal.generatedBy.name}). No la apliques ni la des por aceptada; si hace falta, comentala en el chat.`);
    }
    if (active) lines.push(`Tu tarea activa es «${active.title}» (${active.status}). No hables de otras hasta dejarla en verde o bloqueada.`);
    else if (mine.length === 0 && !(desk.project.coordinator.type === "agent" && desk.project.coordinator.id === agent.id)) {
      lines.push("No tenés una tarea abierta en este proyecto. No la tomes si la skill no es tuya.");
    }
    return { key: "desk", title: "Mesa de trabajo", content: lines.join("\n") };
  }
});

export default defineModule({
  name: "desk",
  order: 125,
  roomSnapshot: (q, scope) => deskSnapshot(q, scope.actor.orgId, scope.room.id).then((desk) => ({ desk })),
  routes(api, ctx) {
    const { db } = ctx;
    const runtime = runtimeOf(ctx);
    api.post("/rooms/:roomId/desk/projects/:projectId/plan/analyze", async (request) => {
      const params = z.object({ roomId: z.string().uuid(), projectId: z.string().uuid() }).parse(request.params);
      return analyzeProjectPlan(db, runtime, actorOf(request), params.roomId, params.projectId);
    });
    api.post("/rooms/:roomId/desk/proposals/:proposalId/accept", async (request) => {
      const params = z.object({ roomId: z.string().uuid(), proposalId: z.string().uuid() }).parse(request.params);
      const body = z.object({
        changes: z.array(z.record(z.string(), z.unknown())).max(20).optional(),
        note: z.string().max(600).optional()
      }).parse(request.body ?? {});
      const desk = await db.tx((q) => acceptPlanProposal(q, actorOf(request), params.roomId, params.proposalId, body));
      return { desk };
    });
    api.post("/rooms/:roomId/desk/proposals/:proposalId/discard", async (request) => {
      const params = z.object({ roomId: z.string().uuid(), proposalId: z.string().uuid() }).parse(request.params);
      const body = z.object({ note: z.string().max(600).optional() }).parse(request.body ?? {});
      const desk = await db.tx((q) => discardPlanProposal(q, actorOf(request), params.roomId, params.proposalId, body));
      return { desk };
    });
    api.get("/rooms/:roomId/desk/progress", async (request) => {
      const params = z.object({ roomId: z.string().uuid() }).parse(request.params);
      const actor = actorOf(request);
      await requireRoomAccess(db, actor, params.roomId);
      const desk = await deskSnapshot(db, actor.orgId, params.roomId);
      return {
        project: desk.project ? { id: desk.project.id, title: desk.project.title } : null,
        progress: desk.progress,
        pendingProposal: desk.pendingProposal,
        planProposals: desk.planProposals
      };
    });
    api.post("/rooms/:roomId/desk/projects/:projectId/activate", async (request) => {
      const params = z.object({ roomId: z.string().uuid(), projectId: z.string().uuid() }).parse(request.params);
      const desk = await db.tx((q) => activateDeskProject(q, actorOf(request), params.roomId, params.projectId));
      return { desk };
    });
    api.post("/rooms/:roomId/desk/projects/:projectId/remove", async (request) => {
      const params = z.object({ roomId: z.string().uuid(), projectId: z.string().uuid() }).parse(request.params);
      const desk = await db.tx((q) => removeDeskProject(q, actorOf(request), params.roomId, params.projectId));
      return { desk };
    });
    api.post("/rooms/:roomId/desk/projects/:projectId/rename", async (request) => {
      const params = z.object({ roomId: z.string().uuid(), projectId: z.string().uuid() }).parse(request.params);
      const body = z.object({ title: z.string() }).parse(request.body);
      const desk = await db.tx((q) => renameDeskProject(q, actorOf(request), params.roomId, params.projectId, body.title));
      return { desk };
    });
    api.post("/rooms/:roomId/desk/projects/:projectId/tasks", async (request) => {
      const params = z.object({ roomId: z.string().uuid(), projectId: z.string().uuid() }).parse(request.params);
      const body = z.object({ title: z.string() }).parse(request.body);
      const desk = await db.tx((q) => addDeskTask(q, actorOf(request), params.roomId, params.projectId, body.title));
      return { desk };
    });
    api.post("/rooms/:roomId/desk/tasks/:taskId", async (request) => {
      const params = z.object({ roomId: z.string().uuid(), taskId: z.string().uuid() }).parse(request.params);
      const body = z.object({
        title: z.string().optional(),
        status: z.enum(["pendiente", "en curso", "en revision", "bloqueado", "listo"]).optional(),
        details: z.string().max(8000).optional(),
        owner: z.object({ type: z.enum(["human", "agent"]), id: z.string().uuid() }).nullable().optional()
      }).parse(request.body ?? {});
      const desk = await db.tx((q) => editDeskTask(q, actorOf(request), params.roomId, params.taskId, body));
      return { desk };
    });
  }
});
