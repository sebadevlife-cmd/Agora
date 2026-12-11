import { z } from "zod";
import { badRequest, forbidden } from "../../lib/errors.ts";
import { registerTool, type ToolContext } from "../tools/registry.ts";
import { postMessage } from "../messages/service.ts";
import { SECRET_NAME } from "../vault/service.ts";

// Bloques de UI que el chat dibuja como tarjetas, chips o formularios.
// El agente publica el bloque con un mensaje; el texto visible queda en el chat.

const requireAgent = (ctx: ToolContext) => {
  if (ctx.actor.principal.type !== "agent") throw forbidden("Esto lo usa el agente en su sesión.");
};

const cardButton = z.object({
  id: z.string().trim().min(1).max(120),
  label: z.string().trim().min(1).max(80),
  kind: z.enum(["action", "link"]).default("action"),
  url: z.string().url().max(500).optional()
});

const cardInput = z.object({
  title: z.string().trim().max(120).optional(),
  text: z.string().trim().max(1000).optional(),
  buttons: z.array(cardButton).max(8).optional()
});

registerTool({
  id: "chat.card",
  name: "Mostrar una tarjeta en el chat",
  description: "Publica en el chat una tarjeta con texto y botones. Para aprobar o rechazar una aprobación el botón usa id «approve:<approvalId>» o «reject:<approvalId>». Los botones de enlace llevan kind=link y url.",
  category: "chat",
  risk: "write",
  input: cardInput,
  async handler(input, ctx: ToolContext) {
    requireAgent(ctx);
    const json = JSON.stringify({ title: input.title ?? null, text: input.text ?? null, buttons: input.buttons ?? [] });
    const visible = [input.title, input.text].filter(Boolean).join("\n\n");
    const text = `${visible ? visible + " " : ""}⟦card⟧${json}`;
    await postMessage(ctx.db, ctx.actor, ctx.roomId, {
      text,
      idempotencyKey: ctx.idempotencyKey
    });
    return { data: { opened: true }, summary: "Publicé una tarjeta en el chat." };
  }
});

const suggestionsInput = z.object({
  title: z.string().trim().max(120).optional(),
  options: z.array(z.string().trim().min(1).max(80)).min(1).max(8)
});

registerTool({
  id: "chat.suggestions",
  name: "Mostrar respuestas sugeridas en el chat",
  description: "Publica en el chat una lista de respuestas sugeridas. La persona elige una para mandarla.",
  category: "chat",
  risk: "write",
  input: suggestionsInput,
  async handler(input, ctx: ToolContext) {
    requireAgent(ctx);
    const json = JSON.stringify({ title: input.title ?? null, options: input.options });
    await postMessage(ctx.db, ctx.actor, ctx.roomId, {
      text: `⟦suggestions⟧${json}`,
      idempotencyKey: ctx.idempotencyKey
    });
    return { data: { opened: true }, summary: "Publicé respuestas sugeridas en el chat." };
  }
});

const secretInput = z.object({
  name: z.string().trim().min(1).max(63),
  label: z.string().trim().min(1).max(120).optional(),
  hint: z.string().trim().max(500).optional()
});

registerTool({
  id: "vault.request_secret",
  name: "Pedir el valor de un secreto en el chat",
  description: "Publica en el chat un campo para que la persona cargue el valor de un secreto de la bóveda. El agente no recibe el valor.",
  category: "vault",
  risk: "write",
  input: secretInput,
  async handler(input, ctx: ToolContext) {
    requireAgent(ctx);
    if (!SECRET_NAME.test(input.name)) {
      throw badRequest("invalid_secret_name", `El nombre «${input.name}» no es válido. Usá minúsculas, con puntos, guiones bajos o guiones.`);
    }
    const json = JSON.stringify({ name: input.name, label: input.label ?? null, hint: input.hint ?? null });
    const visible = `Pedí el secreto «${input.name}». La persona lo carga en la bóveda; el valor no sale del servidor.`;
    const text = `${visible} ⟦secret⟧${json}`;
    await postMessage(ctx.db, ctx.actor, ctx.roomId, {
      text,
      idempotencyKey: ctx.idempotencyKey
    });
    return { data: { opened: true, secretName: input.name }, summary: `Abrí el campo para el secreto «${input.name}».` };
  }
});
