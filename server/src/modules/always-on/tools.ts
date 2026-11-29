import { z } from "zod";
import { forbidden } from "../../lib/errors.ts";
import { registerTool, type ToolContext } from "../tools/registry.ts";
import { armTimer, listMemory, recall, recordDelivery, remember } from "./service.ts";

function agentOf(ctx: ToolContext) {
  if (ctx.actor.principal.type !== "agent") throw forbidden("Esto lo usa el agente en su sesión.");
  return ctx.actor.principal.id;
}

registerTool({
  id: "memory.list",
  name: "Memoria: listar notas",
  description: "Lista las notas que este agente guardó en la sala para retomarlas en otra sesión.",
  category: "memory",
  risk: "read",
  input: z.object({}),
  async handler(_input, ctx) {
    const notes = await listMemory(ctx.db, ctx.roomId, agentOf(ctx));
    return { data: { notes: notes.map((note) => ({ path: note.path, updatedAt: new Date(note.updated_at).toISOString() })) }, summary: `${notes.length} nota(s).` };
  }
});

registerTool({
  id: "memory.read",
  name: "Memoria: leer una nota",
  description: "Lee una nota persistente de este agente en la sala.",
  category: "memory",
  risk: "read",
  input: z.object({ path: z.string().min(1).max(120) }),
  async handler(input, ctx) {
    const note = await recall(ctx.db, ctx.roomId, agentOf(ctx), input.path);
    return { data: note, summary: `Leí ${note.path}.` };
  }
});

registerTool({
  id: "memory.write",
  name: "Memoria: guardar una nota",
  description: "Guarda o reemplaza una nota de este agente en la sala. Sobrevive al cierre de la sesión. Ruta corta, por ejemplo notas/decisiones.",
  category: "memory",
  risk: "write",
  input: z.object({ path: z.string().min(1).max(120), content: z.string().max(20_000) }),
  async handler(input, ctx) {
    const saved = await remember(ctx.db, ctx.actor, ctx.roomId, agentOf(ctx), input.path, input.content);
    return { data: saved, summary: `Guardé ${saved.path}.` };
  }
});

registerTool({
  id: "timer.arm",
  name: "Temporizador: volver a despertar",
  description: "Programa un despertar futuro de este agente. No corre mientras tanto. inMinutes es dentro de cuántos minutos.",
  category: "always-on",
  risk: "write",
  input: z.object({
    name: z.string().trim().min(1).max(120),
    instruction: z.string().trim().min(1).max(4000),
    inMinutes: z.number().int().min(1).max(60 * 24 * 30)
  }),
  async handler(input, ctx) {
    const fireAt = new Date(Date.now() + input.inMinutes * 60_000);
    const timer = await armTimer(ctx.db, ctx.actor, ctx.roomId, agentOf(ctx), {
      name: input.name, instruction: input.instruction, fireAt, idempotencyKey: ctx.idempotencyKey
    });
    return { data: timer, summary: timer.created ? `Vuelvo a despertar en ${input.inMinutes} minutos.` : "Ese temporizador ya estaba armado." };
  }
});

registerTool({
  id: "session.deliver",
  name: "Cerrar la sesión",
  description: "Cierra la sesión always-on. message publica en la sala, silent no dice nada, confirm pide un sí antes de seguir.",
  category: "always-on",
  risk: "write",
  input: z.object({
    outcome: z.enum(["message", "silent", "confirm"]),
    text: z.string().max(12_000).optional()
  }),
  async handler(input, ctx) {
    if (!ctx.job) throw forbidden("session.deliver sólo corre dentro de una sesión.");
    if (input.outcome !== "silent" && !input.text?.trim()) throw forbidden("message y confirm necesitan el texto.");
    const saved = await recordDelivery(ctx.db, ctx.actor, ctx.roomId, ctx.job.id, input.outcome, input.text?.trim() ?? "");
    return { data: saved, summary: input.outcome === "silent" ? "Cierro sin escribir en la sala." : "Dejo el resultado para la sala." };
  }
});
