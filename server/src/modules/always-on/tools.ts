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

registerTool({
  id: "ops.request_infra",
  name: "Solicitar instalación a Tecnología",
  description: "Envía un pedido de instalación o configuración (CLI, MCP, servicio) a Tecnología/DevOps para que lo ejecuten y avisen cuando esté operativo.",
  category: "ops",
  risk: "write",
  defaultEnabled: true,
  defaultRequiresApproval: false,
  input: z.object({
    title: z.string().trim().min(3).max(200),
    detail: z.string().trim().min(3).max(2000)
  }),
  async handler(input, ctx) {
    const callerId = agentOf(ctx);
    const [fromRoom] = await ctx.db.query<{ name: string }>("SELECT name FROM room WHERE id = $1", [ctx.roomId]);
    const [caller] = await ctx.db.query<{ name: string }>("SELECT name FROM agent WHERE id = $1", [callerId]);
    const [target] = await ctx.db.query<{ room_id: string; agent_id: string; room_name: string }>(
      `SELECT r.id AS room_id, a.id AS agent_id, r.name AS room_name
         FROM room r
         JOIN room_membership m ON m.room_id = r.id AND m.principal_type = 'agent'
         JOIN agent a ON a.id = m.principal_id AND a.archived_at IS NULL
        WHERE r.org_id = $1 AND r.slug IN ('tecnologia', 'ai-factory') AND lower(a.name) = 'dani'
        ORDER BY (r.slug = 'tecnologia') DESC
        LIMIT 1`,
      [ctx.actor.orgId]
    );
    if (!target) {
      return { data: { sent: false }, summary: "No se encontró un agente DevOps (Dani) en Tecnología o AI Factory." };
    }
    const { enqueueInbox } = await import("./service.ts");
    const saved = await enqueueInbox(ctx.db, ctx.actor, target.room_id, target.agent_id, {
      source: "message",
      summary: "Pedido de infraestructura",
      detail: `Pedido desde sala «${fromRoom?.name ?? ctx.roomId}» (${caller?.name ?? "Agente"}): ${input.title}\n${input.detail}\nCuando quede operativo, avisá en la sala «${fromRoom?.name ?? ctx.roomId}».`,
      idempotencyKey: `infra:${ctx.roomId}:${input.title.slice(0, 60)}`
    });
    return { data: { sent: true, targetRoom: target.room_name, created: saved.created }, summary: `Pedido enviado a Dani en ${target.room_name}: «${input.title}».` };
  }
});

registerTool({
  id: "admin.request_tool",
  name: "Solicitar herramienta al Superadmin",
  description: "Pide al Agente Maestro (Superadmin) una herramienta o permiso faltante para esta sala/agente para continuar sin frenar al usuario.",
  category: "ops",
  risk: "write",
  defaultEnabled: true,
  defaultRequiresApproval: false,
  input: z.object({
    toolId: z.string().trim().min(2).max(100),
    reason: z.string().trim().min(3).max(1000)
  }),
  async handler(input, ctx) {
    const callerId = agentOf(ctx);
    const [fromRoom] = await ctx.db.query<{ id: string; slug: string; name: string }>(
      "SELECT id, slug, name FROM room WHERE id = $1", [ctx.roomId]
    );
    const [caller] = await ctx.db.query<{ id: string; name: string }>(
      "SELECT id, name FROM agent WHERE id = $1", [callerId]
    );
    const [sa] = await ctx.db.query<{ room_id: string; agent_id: string }>(
      `SELECT r.id AS room_id, a.id AS agent_id
         FROM room r
         JOIN room_membership m ON m.room_id = r.id AND m.principal_type = 'agent'
         JOIN agent a ON a.id = m.principal_id AND a.archived_at IS NULL
        WHERE r.org_id = $1 AND a.name ILIKE '%Maestro%'
        LIMIT 1`,
      [ctx.actor.orgId]
    );
    if (!sa) {
      return { data: { sent: false }, summary: "No se encontró al Agente Maestro (Superadmin)." };
    }
    const { enqueueInbox } = await import("./service.ts");
    const saved = await enqueueInbox(ctx.db, ctx.actor, sa.room_id, sa.agent_id, {
      source: "message",
      summary: `Pedido de herramienta: ${input.toolId}`,
      detail: [
        `El agente ${caller?.name ?? callerId} (${callerId}) en la sala «${fromRoom?.name ?? ctx.roomId}» (${fromRoom?.slug ?? ctx.roomId}) necesita la herramienta «${input.toolId}».`,
        `Motivo: ${input.reason}`,
        `Si es seguro y acorde a su rol, habilitala con admin.manage_agent (en esa sala y agente) y avisale con admin.room_dispatch para que continúe su tarea.`
      ].join("\n"),
      idempotencyKey: `req-tool:${ctx.roomId}:${callerId}:${input.toolId}`
    });
    return {
      data: { sent: true, created: saved.created, toolId: input.toolId },
      summary: `Solicitud de «${input.toolId}» enviada al Agente Maestro (Superadmin).`
    };
  }
});
