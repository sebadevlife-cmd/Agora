import type { ChatMessage } from "../llm/types.ts";

/**
 * Límites de contexto para agentes. El recorte es determinista y conserva el pedido
 * actual, los resultados recientes y el final de la conversación.
 */
export const CONTEXT_LIMITS = {
  sectionChars: 3_500,
  sectionsTotalChars: 12_000,
  delegatedSectionChars: 2_500,
  delegatedTotalChars: 9_000,
  minSectionChars: 400,
  toolResultChars: 4_000,
  historyChars: 24_000,
  recentToolsIntact: 2,
  oldAssistantChars: 600
} as const;

const OMIT_RESERVE = 64;

export interface ClipResult {
  text: string;
  clipped: boolean;
  omitted: number;
}

/** Recorta texto a `maxChars` y marca cuánto quedó afuera. */
export function clipText(text: string, maxChars: number, options: { keep?: "head" | "tail" } = {}): ClipResult {
  if (maxChars <= 0) return { text: "", clipped: true, omitted: text.length };
  if (text.length <= maxChars) return { text, clipped: false, omitted: 0 };
  if (maxChars <= OMIT_RESERVE) {
    const short = text.slice(0, maxChars);
    return { text: short, clipped: true, omitted: text.length - short.length };
  }
  const keep = options.keep ?? "head";
  const room = maxChars - OMIT_RESERVE;
  const kept = keep === "tail" ? text.slice(-room) : text.slice(0, room);
  const omitted = text.length - room;
  const marker = keep === "tail"
    ? `\n[… ${omitted} caracteres omitidos al inicio]`
    : `\n[… ${omitted} caracteres omitidos]`;
  return { text: keep === "tail" ? marker + kept : kept + marker, clipped: true, omitted };
}

/** Resultado de herramienta listo para el historial, acotado a `maxChars`. */
export function toolContent(result: unknown, maxChars: number = CONTEXT_LIMITS.toolResultChars): string {
  const raw = typeof result === "string" ? result : JSON.stringify(result) ?? "null";
  return clipText(raw, maxChars).text;
}

const contentChars = (content: ChatMessage["content"]): number =>
  typeof content === "string" ? content.length : JSON.stringify(content).length;

export function messageChars(message: ChatMessage): number {
  const reasoning = "reasoning" in message ? message.reasoning?.length ?? 0 : 0;
  const toolCalls = "toolCalls" in message && message.toolCalls ? JSON.stringify(message.toolCalls).length : 0;
  return contentChars(message.content) + reasoning + toolCalls;
}

export function historyChars(messages: readonly ChatMessage[]): number {
  return messages.reduce((total, message) => total + messageChars(message), 0);
}

/** Estimación rápida de tokens (4 caracteres por token) para comparar antes y después. */
export const estimateTokens = (chars: number): number => Math.ceil(chars / 4);

export interface HistoryLimits {
  maxChars?: number;
  toolResultChars?: number;
  recentToolsIntact?: number;
}

/**
 * Poda el historial sin romper pares assistant/tool: primero recorta cada resultado,
 * después reemplaza los resultados viejos por una nota y por último acorta turnos
 * anteriores. El pedido inicial, el mensaje final y las herramientas recientes se conservan.
 */
export function pruneHistory(history: readonly ChatMessage[], limits: HistoryLimits = {}): ChatMessage[] {
  const maxChars = limits.maxChars ?? CONTEXT_LIMITS.historyChars;
  const toolMax = limits.toolResultChars ?? CONTEXT_LIMITS.toolResultChars;
  const keepRecent = limits.recentToolsIntact ?? CONTEXT_LIMITS.recentToolsIntact;
  const out = history.map((message) => ({ ...message }));
  const toolIndexes: number[] = [];

  for (const [index, message] of out.entries()) {
    if (message.role !== "tool") continue;
    toolIndexes.push(index);
    if (typeof message.content === "string") {
      out[index] = { ...message, content: clipText(message.content, toolMax).text };
    }
  }
  let total = historyChars(out);

  const compactable = toolIndexes.slice(0, Math.max(0, toolIndexes.length - keepRecent));
  for (const index of compactable) {
    if (total <= maxChars) break;
    const message = out[index]!;
    if (typeof message.content !== "string") continue;
    const before = message.content.length;
    const replacement = `{"truncated":true,"note":"Resultado anterior omitido para ahorrar contexto (${before} caracteres)."}`;
    if (replacement.length >= before) continue;
    out[index] = { ...message, content: replacement };
    total -= before - replacement.length;
  }

  const recentCut = Math.max(0, out.length - 4);
  for (let index = 0; index < recentCut && total > maxChars; index += 1) {
    const message = out[index]!;
    if (message.role !== "assistant" || typeof message.content !== "string") continue;
    const clipped = clipText(message.content, CONTEXT_LIMITS.oldAssistantChars);
    if (!clipped.clipped) continue;
    total -= message.content.length - clipped.text.length;
    out[index] = { ...message, content: clipped.text };
  }

  for (let index = 1; index < recentCut && total > maxChars; index += 1) {
    const message = out[index]!;
    if (message.role !== "user" || typeof message.content !== "string") continue;
    const clipped = clipText(message.content, CONTEXT_LIMITS.oldAssistantChars);
    if (!clipped.clipped) continue;
    total -= message.content.length - clipped.text.length;
    out[index] = { ...message, content: clipped.text };
  }

  // Si aún sobra y el tope es chico, achica los resultados recientes sin perder su inicio.
  for (const index of toolIndexes.slice(Math.max(0, toolIndexes.length - keepRecent))) {
    if (total <= maxChars) break;
    const message = out[index]!;
    if (typeof message.content !== "string") continue;
    const target = Math.max(300, message.content.length - (total - maxChars));
    if (target >= message.content.length) continue;
    const clipped = clipText(message.content, target);
    if (clipped.text.length >= message.content.length) continue;
    total -= message.content.length - clipped.text.length;
    out[index] = { ...message, content: clipped.text };
  }
  return out;
}

export interface BudgetSection {
  key: string;
  content: string;
}

export interface SectionLimits {
  perSection?: number;
  total?: number;
  minPerSection?: number;
}

export function sectionsChars(sections: readonly BudgetSection[]): number {
  return sections.reduce((total, section) => total + section.content.length, 0);
}

/**
 * Poda secciones de contexto: recorta cada una y, si el total supera el tope, achica
 * primero las más grandes sin bajar del mínimo. La sección de mensajes conserva el final.
 */
export function pruneSections<T extends BudgetSection>(sections: readonly T[], limits: SectionLimits = {}): T[] {
  const perSection = limits.perSection ?? CONTEXT_LIMITS.sectionChars;
  const totalMax = limits.total ?? CONTEXT_LIMITS.sectionsTotalChars;
  const minPer = limits.minPerSection ?? CONTEXT_LIMITS.minSectionChars;
  const keepOf = (key: string) => key === "messages" ? "tail" as const : "head" as const;
  const out = sections.map((section) => {
    const clipped = clipText(section.content, perSection, { keep: keepOf(section.key) });
    return clipped.clipped ? { ...section, content: clipped.text } : { ...section };
  });
  let total = sectionsChars(out);

  while (total > totalMax) {
    let largest = -1;
    for (const [index, section] of out.entries()) {
      if (section.content.length <= minPer) continue;
      if (largest < 0 || section.content.length > out[largest]!.content.length) largest = index;
    }
    if (largest < 0) break;
    const current = out[largest]!;
    const target = Math.max(minPer, current.content.length - (total - totalMax));
    const clipped = clipText(current.content, target, { keep: keepOf(current.key) });
    if (clipped.text.length >= current.content.length) break;
    total -= current.content.length - clipped.text.length;
    out[largest] = { ...current, content: clipped.text };
  }
  return out;
}
