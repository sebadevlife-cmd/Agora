import { z } from "zod";
import { forbidden } from "../../lib/errors.ts";
import { registerTool, type ToolContext } from "../tools/registry.ts";
import { postMessage } from "../messages/service.ts";

/** El cliente dibuja el formulario al ver esta marca. La clave nunca viaja en el texto. */
export const CREDENTIAL_MARK = "⟦credencial⟧";

registerTool({
  id: "llm.ask_credential",
  name: "Pedir una credencial en el chat",
  description: "Abre en el chat un formulario para que la persona cargue una clave de modelo o abra el navegador del proveedor. No recibe la clave: no la pidas por texto. Explicá en reason por qué la necesitás y en howToGet cómo conseguirla en la app del proveedor; browseUrl es la URL para abrir el navegador.",
  category: "llm",
  risk: "write",
  input: z.object({
    provider: z.enum(["openai", "gemini"]).default("openai"),
    reason: z.string().trim().min(5).max(500),
    howToGet: z.string().trim().max(800).optional(),
    browseUrl: z.string().url().max(500).optional()
  }),
  async handler(input, ctx: ToolContext) {
    if (ctx.actor.principal.type !== "agent") throw forbidden("Esto lo usa el agente en su sesión.");
    const which = input.provider === "gemini" ? "Gemini (empieza con AIza)" : "OpenAI / Codex";
    const browseUrl = input.browseUrl ?? (input.provider === "gemini" ? "https://aistudio.google.com/apikey" : "https://chatgpt.com/");
    const meta = JSON.stringify({ provider: input.provider, browseUrl });
    const lines = [
      input.reason,
      input.howToGet,
      "Completalo vos: la clave queda en la bóveda y no la veo."
    ].filter(Boolean);
    await postMessage(ctx.db, ctx.actor, ctx.roomId, {
      text: `${lines.join("\n\n")} ${CREDENTIAL_MARK}${meta}`,
      idempotencyKey: ctx.idempotencyKey
    });
    return { data: { opened: true, provider: input.provider }, summary: `Abrí el formulario de credencial (${which}) en el chat.` };
  }
});
