import { z } from "zod";
import { forbidden } from "../../lib/errors.ts";
import { registerTool, type ToolContext } from "../tools/registry.ts";
import { postMessage } from "../messages/service.ts";

/** El cliente dibuja el formulario al ver esta marca. La clave nunca viaja en el texto. */
export const CREDENTIAL_MARK = "⟦credencial⟧";

registerTool({
  id: "llm.ask_credential",
  name: "Pedir una credencial en el chat",
  description: "Abre en el chat un formulario para que la persona cargue una clave de modelo o abra el navegador del proveedor. No recibe la clave: no la pidas por texto.",
  category: "llm",
  risk: "write",
  input: z.object({
    provider: z.enum(["openai", "gemini"]).default("openai")
  }),
  async handler(input, ctx: ToolContext) {
    if (ctx.actor.principal.type !== "agent") throw forbidden("Esto lo usa el agente en su sesión.");
    const which = input.provider === "gemini" ? "Gemini (empieza con AIza)" : "OpenAI / Codex";
    await postMessage(ctx.db, ctx.actor, ctx.roomId, {
      text: `Abrí el formulario para ${which}. Completalo vos: la clave queda en la bóveda y no la veo. ${CREDENTIAL_MARK}`,
      idempotencyKey: ctx.idempotencyKey
    });
    return { data: { opened: true, provider: input.provider }, summary: "Abrí el formulario de credencial en el chat." };
  }
});
