import type { GTranscriptEntry } from "./api.ts";

export interface MeetingSummary {
  decisions: string[];
  actionItems: Array<{ task: string; owner: string | null; due: string | null }>;
  openQuestions: string[];
}

const DECISION = /\b(decidimos|decidi[óo]|acordamos|acordado|queda(?:mos)? en|definimos|resolvimos|aprobamos|vamos con)\b/i;
const ACTION = /\b(me encargo|me ocupo|voy a|vas a|va a|tengo que|hay que|queda pendiente|tarea|pendiente|lo hago|lo preparo)\b/i;
const DUE = /\b((?:para|antes del?|el|hasta el)\s+(?:(?:lunes|martes|mi[ée]rcoles|jueves|viernes|s[áa]bado|domingo)(?:\s+\d{1,2}(?:\s+de\s+[a-záéíóú]+)?)?|\d{1,2}\s+de\s+[a-záéíóú]+|\d{1,2}\/\d{1,2}(?:\/\d{2,4})?|ma[ñn]ana|fin de mes|la semana que viene|la pr[óo]xima semana))/i;

const clean = (text: string) => text.replace(/\s+/g, " ").trim();

/**
 * Resumen determinista (sin red) de una transcripción: decisiones, tareas con responsable y
 * fecha, y preguntas abiertas. Se usa con el modelo local o si el externo falla.
 */
export function summarizeTranscript(entries: GTranscriptEntry[]): MeetingSummary {
  const summary: MeetingSummary = { decisions: [], actionItems: [], openQuestions: [] };
  for (const entry of entries) {
    for (const sentence of entry.text.split(/(?<=[.!?¿])\s+(?=[A-ZÁÉÍÓÚÑ¿¡])/)) {
      const text = clean(sentence);
      if (!text) continue;
      if (/\?\s*$/.test(text) || text.startsWith("¿")) {
        summary.openQuestions.push(`${text} (${entry.participant})`);
      } else if (DECISION.test(text)) {
        summary.decisions.push(text);
      } else if (ACTION.test(text)) {
        const due = DUE.exec(text)?.[1] ?? null;
        const named = /^([A-ZÁÉÍÓÚÑ][a-záéíóúñ]+)\s+(?:va a|se encarga|se ocupa)/.exec(text)?.[1];
        summary.actionItems.push({ task: text, owner: named ?? entry.participant, due: due ? clean(due) : null });
      }
    }
  }
  return summary;
}

export function summaryPoints(summary: MeetingSummary): string[] {
  return [
    ...summary.decisions.map((d) => `Decisión: ${d}`),
    ...summary.actionItems.map((a) => `Tarea: ${a.task} — ${a.owner ?? "sin responsable"}${a.due ? ` — ${a.due}` : ""}`),
    ...summary.openQuestions.map((q) => `Pregunta abierta: ${q}`)
  ].slice(0, 200).map((point) => point.slice(0, 1000));
}

export function summaryMessage(title: string, summary: MeetingSummary): string {
  const block = (heading: string, lines: string[]) => (lines.length ? `**${heading}**\n${lines.map((line) => `- ${line}`).join("\n")}` : "");
  return [
    `Resumen de «${title}».`,
    block("Decisiones", summary.decisions),
    block("Tareas", summary.actionItems.map((a) => `${a.task} (${a.owner ?? "sin responsable"}${a.due ? `, ${a.due}` : ""})`)),
    block("Preguntas abiertas", summary.openQuestions),
    !summary.decisions.length && !summary.actionItems.length && !summary.openQuestions.length ? "No encontré decisiones ni tareas explícitas en la transcripción." : ""
  ].filter(Boolean).join("\n\n").slice(0, 12000);
}

export function transcriptMarkdown(title: string, startedAt: string, entries: GTranscriptEntry[]): string {
  const lines = [`# Transcripción: ${title}`, "", `Reunión del ${startedAt}`, ""];
  for (const entry of entries) {
    const time = entry.startTime ? new Date(entry.startTime).toISOString().slice(11, 16) : "";
    lines.push(`**${entry.participant}**${time ? ` (${time})` : ""}: ${entry.text}`, "");
  }
  return lines.join("\n");
}

/** Lee la respuesta JSON de un modelo externo; null si no respeta el formato. */
export function parseModelSummary(text: string): MeetingSummary | null {
  const match = /\{[\s\S]*\}/.exec(text);
  if (!match) return null;
  try {
    const data = JSON.parse(match[0]) as Partial<MeetingSummary>;
    const strings = (value: unknown) => (Array.isArray(value) ? value.map(String).map(clean).filter(Boolean) : []);
    return {
      decisions: strings(data.decisions),
      actionItems: Array.isArray(data.actionItems)
        ? data.actionItems.map((item) => ({ task: clean(String(item?.task ?? "")), owner: item?.owner ? String(item.owner) : null, due: item?.due ? String(item.due) : null })).filter((item) => item.task)
        : [],
      openQuestions: strings(data.openQuestions)
    };
  } catch {
    return null;
  }
}
