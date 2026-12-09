import type { ModelProvider, ModelRequest, ModelResponse, RulesHints } from "./types.ts";

/**
 * Proveedor local y determinista: reproduce el comportamiento del prototipo
 * (dist/model.js requestedUpdate/defaultReply) sin claves ni red. Sirve para tests,
 * demos sin conexión y como respaldo cuando un proveedor externo no está configurado.
 */

const palette: Record<string, string> = {
  azul: "#304CCA", verde: "#166753", terracota: "#A64732", violeta: "#69519C",
  negro: "#242526", naranja: "#BC5129", rojo: "#A43747", rosa: "#BC5478",
  amarillo: "#836309", celeste: "#297D9D", gris: "#626973", blanco: "#FFFEF6"
};
const aliases: Record<string, string> = { cobalto: "azul", coral: "terracota", morado: "violeta", lila: "violeta", crema: "blanco" };

const folded = (text: string) => text.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");

function quoted(text: string): string {
  const match = text.match(/[“"«‘']([^”"»’']+)[”"»’']/u);
  return match ? match[1]!.trim() : "";
}

function afterField(text: string, field: "headline" | "subtitle"): string {
  const pattern = field === "headline" ? /(?:titular|t[ií]tulo|encabezado)/i : /(?:bajada|subt[ií]tulo|eslogan|lema|slogan|frase|texto)/i;
  const match = pattern.exec(text);
  if (!match) return "";
  const tail = text.slice(match.index + match[0].length).trim();
  const replacement = tail.match(/^(?:(?:deber[ií]a\s+)?(?:que\s+)?(?:sea|diga)|por|a|como|con|=|:)\s*[:=]?\s*(.+)$/i);
  return quoted(tail) || (replacement ? replacement[1]!.trim() : "");
}

function selectedColor(text: string): string | null {
  const custom = text.match(/#[\da-f]{6}\b/i);
  if (custom) return custom[0];
  for (const word of text.split(/[^a-z]+/)) {
    if (Object.hasOwn(palette, word)) return palette[word]!;
    if (Object.hasOwn(aliases, word)) return palette[aliases[word]!]!;
  }
  return null;
}

export interface RequestedUpdate {
  patch: Record<string, unknown>;
  note: string;
  reply: string;
}

export function requestedUpdate(artifact: { type: string; content: Record<string, unknown> }, instruction: string): RequestedUpdate | null {
  const value = folded(instruction);
  if (/^(?:¿|\?|que\s+color\s+(?:tiene|es)|cual(?:es)?\s+(?:es|son))/.test(value) &&
      !/\b(?:puedes|podes|podiamos|podrias|cambiamos|probamos)\b/.test(value)) return null;
  const patch: Record<string, unknown> = {};
  const changes: string[] = [];
  const title = afterField(instruction, "headline");
  if (title) {
    patch.headline = title;
    changes.push("el título");
  }
  const subtitle = afterField(instruction, "subtitle");
  if (subtitle) {
    patch.subtitle = subtitle;
    changes.push("la bajada");
  }
  if (artifact.type === "poster") {
    const color = selectedColor(value.replace(/[“"«‘'][^”"»’']+[”"»’']/gu, ""));
    if (color && (/\b(?:color|tono|paleta|fondo|tinta|proba|probemos|cambia|cambiar|usa|usar|quiero|pone|poner|pasalo|prefiero|hacelo|hazlo|ponlo|aplica)\b/.test(value) || value.split(/\s+/).length <= 2)) {
      patch.color = color;
      changes.push("el color");
    }
  } else {
    const add = instruction.match(/(?:agreg[aá]|agregar|a[nñ]ad[ií]r?|a[nñ]ade|sum[aá]|sumar|inclu[ií]r?|incluye|incorpor[aá])\s+(?:(?:un[ao]?|el|la|otro|otra)\s+)?(?:(?:nuevo|nueva)\s+)?(?:punto|acci[oó]n|tarea|paso|secci[oó]n|idea|al\s+plan)?\s*[:\-]?\s*(.+)/i);
    if (add && !title && !subtitle) {
      const point = quoted(add[1]!) || add[1]!.trim().replace(/^[:\-]\s*/, "");
      const points = Array.isArray(artifact.content.points) ? (artifact.content.points as string[]) : [];
      if (point && !points.includes(point)) {
        patch.addPoints = [point];
        changes.push("la lista de puntos");
      }
    }
  }
  if (!changes.length) return null;
  return { patch, note: `Actualización de ${changes.join(" y ")}`, reply: `Actualicé ${changes.join(" y ")}.` };
}

function defaultReply(hints: RulesHints): string {
  const artifact = hints.artifact;
  if (hints.attachments[0]) return `Recibí «${hints.attachments[0].name}». Quedó disponible en la conversación.`;
  const text = folded(hints.instruction);
  if (!artifact) return "Todavía no hay una pieza en la mesa de trabajo. Cuando la abran, puedo ayudar a editarla.";
  const content = artifact.content;
  const points = Array.isArray(content.points) ? (content.points as string[]) : [];
  if (/\b(resumen|resumir|estado|resumime)\b/.test(text)) {
    const detail = artifact.type === "poster"
      ? [content.headline, content.subtitle].filter(Boolean).join(" ")
      : points.join(" ");
    return `Vamos por ${artifact.label ?? "la primera versión"} de «${String(content.name ?? artifact.title)}». ${detail || "Podemos sumar el primer punto."}`;
  }
  if (/^(gracias|genial|perfecto|listo|excelente)[!.\s]*$/.test(text)) {
    return "Queda registrada la revisión. La última versión está en la mesa de trabajo.";
  }
  if (/\b(arquitectura|analiz|diagnost|adr|especif|diseno tecnico)\b/.test(text)) {
    return "Con el modelo local no puedo analizar la arquitectura. Cuando haya un modelo en el ruteo técnico, desarrollo el mapa de límites, las decisiones ya tomadas y un solo ADR candidato. Mientras tanto no invento el análisis ni abro una spec.";
  }
  if (/^(?:hola|buen[oa]s(?:\s+dias|\s+tardes|\s+noches)?)[!.\s]*$/.test(text)) {
    return "Hola. Decime qué hay que hacer y lo hacemos.";
  }
  if (/\bwhatsapp\b/.test(text) && /\d{8,}/.test(hints.instruction)) {
    return "No llegué a un modelo que pueda enviar el WhatsApp. No lo mandé. Cuando la cascada responda, una prueba a un número que ya pediste sale directo, sin hipótesis ni aprobación.";
  }
  return artifact.type === "poster"
    ? "Podemos probar un color o ajustar el texto del cartel. Decime, por ejemplo, «cambiá el color a verde»."
    : "Podemos editar el título o sumar un punto al documento. Probá con «agregá un punto: revisar el borrador con el equipo».";
}

const denialCodes = new Set(["role_forbidden", "tool_disabled", "tool_not_assigned", "room_archived"]);

function finalFromToolResult(request: ModelRequest, raw: string): string {
  const change = request.hints.artifact ? requestedUpdate(request.hints.artifact, request.hints.instruction) : null;
  let result: { ok?: boolean; data?: { changed?: boolean; revision?: { label?: string } }; error?: { code?: string; message?: string } };
  try {
    result = JSON.parse(raw);
  } catch {
    return "Listo.";
  }
  if (result.ok) {
    if (result.data?.changed === false) return "La pieza ya tenía ese ajuste. Podés revisarla en la mesa de trabajo.";
    const label = result.data?.revision?.label;
    return `${change?.reply ?? "Actualicé la pieza."}${label ? ` Ya podés ver la versión ${label} en la mesa de trabajo.` : ""}`;
  }
  const code = result.error?.code ?? "";
  if (code === "approval_rejected") return `Entendido, no apliqué el cambio. ${result.error?.message ?? ""}`.trim();
  if (denialCodes.has(code)) return `No puedo editar la pieza en esta sala: ${result.error?.message ?? "no tengo permiso."}`;
  return `No pude aplicar el cambio: ${result.error?.message ?? "algo salió mal."}`;
}

export const rulesProvider: ModelProvider = {
  id: "rules",
  external: false,
  available: () => true,
  defaultModel: () => "rules",
  async generate(request): Promise<ModelResponse> {
    const base = { provider: "rules", model: "rules" };
    const last = request.messages.at(-1);
    if (last?.role === "tool") return { ...base, text: finalFromToolResult(request, last.content), toolCalls: [] };

    const { hints } = request;
    const change = hints.artifact ? requestedUpdate(hints.artifact, hints.instruction) : null;
    if (change && hints.artifact) {
      if (request.tools.some((tool) => tool.name === "artifact.propose_revision")) {
        return {
          ...base,
          text: "",
          toolCalls: [{
            id: "call_0",
            name: "artifact.propose_revision",
            args: {
              artifactId: hints.artifact.id,
              ...(hints.artifact.revisionId ? { baseRevisionId: hints.artifact.revisionId } : {}),
              patch: change.patch,
              note: change.note
            }
          }]
        };
      }
      return { ...base, text: `No puedo editar la pieza en esta sala. Mi propuesta: ${change.note.toLowerCase()}.`, toolCalls: [] };
    }
    return { ...base, text: defaultReply(hints), toolCalls: [] };
  }
};
