import { z } from "zod";
import "./tools.ts";
import { actorOf } from "../../lib/auth.ts";
import { defineModule } from "../../lib/module.ts";
import { registerContextProvider } from "../agents/context.ts";
import { activateDeskProject, addDeskTask, completeDeskProject, deskSnapshot, editDeskTask, removeDeskProject, renameDeskProject } from "./ownership.ts";

registerContextProvider({
  name: "desk",
  order: 120,
  async provide({ db, room, agent }) {
    const desk = await deskSnapshot(db, room.id);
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
  roomSnapshot: (q, scope) => deskSnapshot(q, scope.room.id).then((desk) => ({ desk })),
  routes(api, { db }) {
    api.post("/rooms/:roomId/desk/projects/:projectId/activate", async (request) => {
      const params = z.object({ roomId: z.string().uuid(), projectId: z.string().uuid() }).parse(request.params);
      const desk = await db.tx((q) => activateDeskProject(q, actorOf(request), params.roomId, params.projectId));
      return { desk };
    });
    api.post("/rooms/:roomId/desk/projects/:projectId/complete", async (request) => {
      const params = z.object({ roomId: z.string().uuid(), projectId: z.string().uuid() }).parse(request.params);
      const desk = await db.tx((q) => completeDeskProject(q, actorOf(request), params.roomId, params.projectId));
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
