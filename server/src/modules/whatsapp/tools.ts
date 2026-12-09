import { z } from "zod";
import { registerTool } from "../tools/registry.ts";
import { sendDirect } from "./service.ts";

registerTool({
  id: "whatsapp.send_text",
  name: "Enviar un WhatsApp",
  description: "Envía un solo mensaje por el WhatsApp vinculado de la sala al número que una persona de la sala ya pidió. Sirve para una prueba o un envío puntual. No la uses para una lista de leads ni para una campaña.",
  category: "messaging",
  risk: "external",
  defaultEnabled: true,
  defaultRequiresApproval: false,
  input: z.object({
    to: z.string().trim().min(8).max(20),
    text: z.string().trim().min(1).max(500)
  }),
  async handler(input, ctx) {
    const sent = await sendDirect(ctx.db, ctx.actor, ctx.roomId, input);
    return { data: sent, summary: sent.messageId ? "WhatsApp enviado." : "WhatsApp enviado, sin id de mensaje." };
  }
});
