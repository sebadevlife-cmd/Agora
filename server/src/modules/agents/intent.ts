const fold = (text: string) => text.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");

const DELEGATION = /\b(aporten|llenenlo|llenalo|llenen|completenlo|completen|haganlo|hagalo|trabajenlo|trabajen|resuelvanlo|resuelvan|avancen|encarguense|encargense|propongan|iteren|definanlo|cierrenlo)\b/;
const AUTONOMY = /\b(uds|ustedes|solos|autonoma|autonomo|autonomamente|sin preguntar|encarguense)\b/;
const EXPLICIT = /\b(de forma autonoma|trabajarlo solo|trabajalo solo|segui hasta|sigan hasta|el objetivo es|la meta es|objetivo:|meta:)\b/;

/** Un pedido para que el equipo lo resuelva solo, no una consulta. */
export function readObjective(text: string): string | null {
  const trimmed = text.trim();
  if (trimmed.length < 8) return null;
  const folded = fold(trimmed);
  const delegation = DELEGATION.test(folded);
  const autonomy = AUTONOMY.test(folded);
  const explicit = EXPLICIT.test(folded);
  if (/\?\s*$/.test(trimmed) && !(delegation && autonomy)) return null;
  if (!(explicit || (delegation && autonomy))) return null;
  return trimmed.slice(0, 500);
}

/** Minutos hasta el primer seguimiento. Si no hay plazo, uno corto para no dejar el objetivo abierto. */
export function followUpMinutes(text: string): number {
  const folded = fold(text);
  const minutes = folded.match(/\b(\d{1,4})\s*min/);
  if (minutes) return clamp(Number(minutes[1]), 5, 24 * 60);
  const hours = folded.match(/\b(\d{1,3})\s*hora/);
  if (hours) return clamp(Number(hours[1]) * 30, 15, 24 * 60);
  if (/\bhoy\b/.test(folded)) return 40;
  if (/\bmanana\b/.test(folded)) return 4 * 60;
  if (/\besta semana\b/.test(folded)) return 8 * 60;
  return 25;
}

export function isCorrection(text: string): boolean {
  if (readObjective(text)) return false;
  const folded = fold(text).trim();
  if (/^(no|nop|para nada)[.!]?$/.test(folded)) return true;
  return /\b(no estoy de acuerdo|no me convence|esta mal|corregi|cambialo|cambia eso|mejor no|eso no|no es asi|no quiero que|prefiero que|al reves|no lo hagas)\b/.test(folded);
}

export function isAffirmation(text: string): boolean {
  const folded = fold(text).trim().replace(/[.!]+$/g, "");
  return /^(si|dale|ok|de acuerdo|sumalo( al soul)?|guardalo|queda asi|confirmo)$/.test(folded);
}

/** La frase que se puede guardar, si el pedido ya trae el criterio. */
export function proposedRule(text: string): string | null {
  const cleaned = text.trim().replace(/\s+/g, " ");
  if (cleaned.length < 12 || cleaned.length > 240) return null;
  if (isAffirmation(cleaned) || /^(no|nop|para nada)[.!]?$/i.test(cleaned)) return null;
  return cleaned;
}

export const OBJECTIVE_TIMER = "Seguimiento del objetivo";

export const DELEGATION_STEER = [
  "Te delegaron este paso. No redescribas el plan.",
  "Hacé el cambio ahora: si GitHub está conectado, rama, commit y pull request; si no, dejá el code_change en la mesa.",
  "No menciones de vuelta a quien te lo pasó salvo que estés bloqueado."
].join(" ");

export const OBJECTIVE_STEER = [
  "Este mensaje es un objetivo para trabajarlo de forma autónoma, no una consulta de una sola respuesta.",
  "Si no hay plazo ni meta medible, definilos con lo que permiten esta sala, su Soul y la pieza vigente. Decilos en la respuesta, en concreto.",
  "Hacé ahora el primer paso real. Dejá el plan en la mesa: cada paso en su línea, empezando por «Tarea:», y la spec con aifactory.save_artifact. Un resumen en el chat no registra nada y no cumple el objetivo.",
  "No le preguntes a la persona cómo seguir: coordiná con los otros roles de la sala y, si hace falta que entre otro, mencionalo.",
  "Guardá el plan con memory.write en la ruta objetivos/vigente: meta, plazo y qué falta. No declares el objetivo cumplido hasta que la mesa o el repositorio hayan cambiado.",
  "Si falta otro paso, armá un solo timer.arm. Con plazo de hoy, volvé en 30 minutos o menos. Sin plazo, entre 20 y 120 minutos.",
  "No publiques, fusiones ni desplegués. Eso espera un sí de una persona."
].join(" ");

export const LEARN_PROPOSE = "La persona corrigió el trabajo anterior. No cambies el Soul. Proponé una sola regla, en una frase, para sumarla al Soul de esta sala, y pedí un sí. No la des por guardada.";

export const LEARN_SAVED = "La persona confirmó y la regla ya quedó en el Soul de esta sala. Confirmá en una frase qué se va a tener en cuenta de ahora en más.";

export function objectiveFollowUp(ask: string): string {
  return [
    "Objetivo abierto en esta sala.",
    `Pedido original: ${ask.trim().slice(0, 500)}`,
    "Leé memory objetivos/vigente y la pieza vigente.",
    "Si el turno anterior sólo describió el plan, no lo repitas.",
    "Escribí lo que falta como líneas «Tarea: …» y guardá o actualizá la pieza. Si podés cambiar código, hacelo en una rama.",
    "Sólo cerrá en silencio con session.deliver silent si la mesa o el remoto ya tienen el cambio pedido. Si no, hacé ese paso ahora y armá un solo timer.arm.",
    "Si el plazo venció o hace falta una persona, contá en un mensaje corto qué quedó."
  ].join("\n");
}

function clamp(value: number, min: number, max: number) {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}
