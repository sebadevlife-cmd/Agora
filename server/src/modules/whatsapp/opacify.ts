import { createHash } from "node:crypto";

const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const PHONE = /(?:\+|00)?\d[\d\s().-]{6,}\d/g;

/** Saca teléfonos y correos del texto que puede ver un agente. */
export function opacify(text: string): { text: string; redactions: number } {
  let redactions = 0;
  const next = text
    .replace(EMAIL, () => { redactions += 1; return "⟦correo⟧"; })
    .replace(PHONE, () => { redactions += 1; return "⟦teléfono⟧"; });
  return { text: next, redactions };
}

export function contactKey(phone: string): string {
  const digits = phone.replace(/\D/g, "");
  return createHash("sha256").update(digits).digest("hex").slice(0, 24);
}

/** Dígitos de un JID de WhatsApp, si el identificador es un teléfono. */
export function phoneFromJid(jid: string): string {
  if (!jid.endsWith("@s.whatsapp.net")) return "";
  const digits = jid.split("@")[0]?.split(":")[0] ?? "";
  return /^\d{8,15}$/.test(digits) ? digits : "";
}

export function contactLabel(name: string, phone: string): string {
  const digits = phone.replace(/\D/g, "");
  const tail = digits.slice(-4);
  const who = name.trim() || "Contacto";
  return tail ? `${who} ···${tail}` : who;
}

export function messageCard(input: { contactLabel: string; direction: "in" | "out"; text: string }) {
  return {
    type: "a2ui.card",
    surface: "whatsapp",
    title: input.contactLabel,
    body: input.text,
    direction: input.direction
  };
}

/** Solo se responde a un contacto que ya escribió, y no dos veces seguidas. */
export function canReply(input: { hasInbound: boolean; lastOutboundAt: Date | null; now: Date; text: string }):
  { ok: true; text: string } | { ok: false; reason: string } {
  const text = input.text.trim();
  if (!text) return { ok: false, reason: "Escribe la respuesta." };
  if (text.length > 1000) return { ok: false, reason: "La respuesta supera los 1000 caracteres." };
  if (!input.hasInbound) return { ok: false, reason: "Solo se responde a quien ya escribió." };
  if (input.lastOutboundAt && input.now.getTime() - input.lastOutboundAt.getTime() < 3000) {
    return { ok: false, reason: "Espera un momento antes de enviar otro mensaje a este contacto." };
  }
  return { ok: true, text };
}
