import type { Principal } from "../../lib/principal.ts";
import type { ToolContext } from "../tools/registry.ts";
import { raiseAlert, responsibleHuman } from "../alerts/service.ts";
import { editDeskTask } from "../desk/ownership.ts";
import { enqueueInbox } from "./service.ts";
import { agentHasTools, holderOfTools, toolsForTask } from "./task-tools.ts";

interface AssignmentInput {
  taskId: string;
  projectId: string;
  title: string;
  previousOwner: Principal | null;
  owner: Principal | null;
}

export interface AssignmentOutcome {
  owner: Principal | null;
  ownerName: string | null;
  woke: boolean;
  reassignedTo: string | null;
  escalated: boolean;
  confirmation: string;
}

const same = (a: Principal | null, b: Principal | null) =>
  Boolean(a && b && a.type === b.type && a.id === b.id);

async function nameOf(q: ToolContext["db"], owner: Principal | null): Promise<string | null> {
  if (!owner) return null;
  if (owner.type === "agent") {
    const [row] = await q.query<{ name: string }>("SELECT name FROM agent WHERE id = $1", [owner.id]);
    return row?.name ?? "el agente";
  }
  const [row] = await q.query<{ name: string }>("SELECT name FROM app_user WHERE id = $1", [owner.id]);
  return row?.name ?? "la persona";
}


/**
 * Después de asignar una tarea: valida el destino y sus herramientas, despierta al
 * responsable una sola vez y devuelve la confirmación para quien delegó.
 * Si faltan herramientas, reasigna a quien las tenga o escala al responsable del proyecto.
 */
export async function confirmAssignment(ctx: ToolContext, input: AssignmentInput): Promise<AssignmentOutcome> {
  const ownerName = await nameOf(ctx.db, input.owner);
  const unchanged = same(input.previousOwner, input.owner);
  if (!input.owner || unchanged) {
    return { owner: input.owner, ownerName, woke: false, reassignedTo: null, escalated: false, confirmation: ownerName ? `La tarea sigue a cargo de ${ownerName}.` : "La tarea quedó sin responsable." };
  }
  if (input.owner.type !== "agent") {
    return { owner: input.owner, ownerName, woke: false, reassignedTo: null, escalated: false, confirmation: `La tarea quedó a cargo de ${ownerName}.` };
  }
  const [room] = await ctx.db.query<{ always_on_paused: boolean; autonomy_level: string }>(
    "SELECT always_on_paused, autonomy_level FROM room WHERE id = $1",
    [ctx.roomId]
  );
  if (room?.always_on_paused) {
    return { owner: input.owner, ownerName, woke: false, reassignedTo: null, escalated: false, confirmation: `La tarea quedó a cargo de ${ownerName}; la sala está en pausa y no lo desperté.` };
  }

  const needed = toolsForTask(input.title);
  let finalOwner = input.owner;
  let finalName = ownerName;
  let reassignedTo: string | null = null;
  let escalated = false;

  if (needed.length && !(await agentHasTools(ctx.db, ctx.actor.orgId, ctx.roomId, finalOwner.id, needed, ctx.env.defaultModel))) {
    const holder = await holderOfTools(ctx.db, ctx.actor.orgId, ctx.roomId, finalOwner.id, needed, ctx.env.defaultModel);
    if (holder && room?.autonomy_level !== "supervised") {
      await editDeskTask(ctx.db, ctx.actor, ctx.roomId, input.taskId, { owner: { type: "agent", id: holder.id } });
      finalOwner = { type: "agent", id: holder.id };
      finalName = holder.name;
      reassignedTo = holder.name;
    } else {
      const human = await responsibleHuman(ctx.db, ctx.roomId, input.projectId);
      await raiseAlert(ctx.db, {
        orgId: ctx.actor.orgId,
        roomId: ctx.roomId,
        kind: "missing_means",
        taskId: input.taskId,
        projectId: input.projectId,
        agentId: input.owner.id,
        title: `Asignación sin herramientas: ${input.title}`.slice(0, 220),
        reason: `${ownerName} no tiene ${needed.join(", ")} para la tarea «${input.title}».`,
        needed: `Dale ${needed.join(", ")} a ${ownerName} en la sala, o asigná la tarea a quien la tenga${human ? ` (${human.name})` : ""}.`,
        means: `tool:${needed[0]}`,
        dedupeKey: `missing_means:${input.taskId}`
      });
      return {
        owner: finalOwner, ownerName: finalName, woke: false, reassignedTo: null, escalated: true,
        confirmation: `Asigné a ${finalName}, pero no tiene ${needed.join(", ")}: no lo desperté y avisé a la persona responsable del proyecto.`
      };
    }
  }

  const actor = { orgId: ctx.actor.orgId, principal: finalOwner };
  const saved = await enqueueInbox(ctx.db, actor, ctx.roomId, finalOwner.id, {
    source: "message",
    summary: "Tarea asignada",
    detail: [
      `Te asignaron la tarea «${input.title}» del proyecto.`,
      "Arrancala ahora: leé lo que haga falta, hacé el próximo paso concreto y dejá el aviso en la sala.",
      "Si te falta una herramienta o credencial, no insistas: decí cuál falta y devolvé la tarea con lo que necesitás."
    ].join("\n").slice(0, 4000),
    idempotencyKey: `assigned:${input.taskId}:${finalOwner.id}`
  });
  const prefix = reassignedTo ? `Asigné a ${ownerName}, que no tenía las herramientas; la tomó ${finalName}.` : `Asigné la tarea a ${finalName}.`;
  return {
    owner: finalOwner,
    ownerName: finalName,
    woke: saved.created,
    reassignedTo,
    escalated,
    confirmation: `${prefix} ${saved.created ? "La desperté con el próximo paso." : "Ya estaba despierto para esta tarea."}`
  };
}
