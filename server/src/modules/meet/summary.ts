import { z } from "zod";
import type { RuntimeEnv } from "../jobs/env.ts";
import { resolveModel } from "../agents/models/index.ts";
import { Pseudonymizer } from "../agents/pii.ts";
import type { AssembledTranscript } from "./transcript.ts";

export interface ActionItem {
  owner: string | null;
  task: string;
  /** Fecha ISO (YYYY-MM-DD) si se mencionó una. */
  due: string | null;
}

export interface MeetingSummary {
  summary: string;
  decisions: string[];
  actionItems: ActionItem[];
  openQuestions: string[];
  /** rules = extracción local sin red; si no, el proveedor de modelos usado. */
  source: string;
}

const summarySchema = z.object({
  summary: z.string().max(4000),
  decisions: z.array(z.string().max(500)).max(30).default([]),
  actionItems: z.array(z.object({ owner: z.string().max(80).nullable().optional(), task: z.string().max(500), due: z.string().max(20).nullable().optional() })).max(40).default([]),
  openQuestions: z.array(z.string().max(500)).max(30).default([])
});

const fold = (text: string) => text.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
const WEEKDAYS = ["domingo", "lunes", "martes", "miercoles", "jueves", "viernes", "sabado"];
const MONTHS = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];

const isoDay = (date: Date) => date.toISOString().slice(0, 10);

/** Fecha mencionada en una frase, relativa al día de la reunión. */
export function parseDue(sentence: string, meetingDay: Date): string | null {
  const text = fold(sentence);
  const base = new Date(Date.UTC(meetingDay.getUTCFullYear(), meetingDay.getUTCMonth(), meetingDay.getUTCDate()));
  const plus = (days: number) => isoDay(new Date(base.getTime() + days * 86_400_000));
  if (/\bpasado manana\b/.test(text)) return plus(2);
  if (/\bmanana\b/.test(text)) return plus(1);
  if (/\bhoy\b/.test(text)) return plus(0);
  const numeric = text.match(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/);
  if (numeric) {
    const year = numeric[3] ? Number(numeric[3].length === 2 ? `20${numeric[3]}` : numeric[3]) : base.getUTCFullYear();
    const date = new Date(Date.UTC(year, Number(numeric[2]) - 1, Number(numeric[1])));
    if (!numeric[3] && date < base) date.setUTCFullYear(year + 1);
    return isoDay(date);
  }
  const named = text.match(new RegExp(`\\b(\\d{1,2}) de (${MONTHS.join("|")})\\b`));
  if (named) {
    const date = new Date(Date.UTC(base.getUTCFullYear(), MONTHS.indexOf(named[2]!), Number(named[1])));
    if (date < base) date.setUTCFullYear(date.getUTCFullYear() + 1);
    return isoDay(date);
  }
  if (/\bfin de mes\b/.test(text)) return isoDay(new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth() + 1, 0)));
  if (/\bproxima semana\b|\bla semana que viene\b/.test(text)) return plus(7);
  const weekday = WEEKDAYS.findIndex((day) => new RegExp(`\\b${day}\\b`).test(text));
  if (weekday >= 0) {
    const delta = (weekday - base.getUTCDay() + 7) % 7 || 7;
    return plus(delta);
  }
  return null;
}

const DECISION = /\b(decidimos|acordamos|quedamos en|queda(?:mos)? asi|vamos con|aprobamos|aprobado|se decide|se decidio|la decision es|definimos)\b/;
const ACTION = /\b(me encargo|me ocupo|yo hago|voy a|vas a|va a|se encarga|te encargas|encargate|hay que|tenemos que|tenes que|tiene que|queda pendiente|pendiente)\b/;
const OWNER_THIRD = /^(?:que\s+)?([A-ZÁÉÍÓÚÑ][\wáéíóúñ]+)\s+(?:se encarga|se ocupa|va a|tiene que|hace)\b/;

function sentences(text: string): string[] {
  return text.split(/(?<=[.!?])\s+/).map((s) => s.trim()).filter((s) => s.length > 3);
}

/** Extracción local y determinista (proveedor "rules" o si el modelo falla). */
export function heuristicSummary(transcript: AssembledTranscript): MeetingSummary {
  const day = new Date(transcript.json.startedAt);
  const decisions: string[] = [];
  const actionItems: ActionItem[] = [];
  const openQuestions: string[] = [];
  const topics: string[] = [];
  for (const turn of transcript.json.segments) {
    for (const sentence of sentences(turn.text)) {
      const folded = fold(sentence);
      if (sentence.endsWith("?")) {
        openQuestions.push(`${turn.speaker}: ${sentence}`);
        continue;
      }
      if (DECISION.test(folded)) {
        decisions.push(sentence.replace(/^(bueno|ok|dale|entonces),?\s+/i, ""));
        continue;
      }
      if (ACTION.test(folded)) {
        const third = sentence.match(OWNER_THIRD);
        const owner = third ? third[1]! : /\b(me encargo|me ocupo|yo hago|voy a)\b/.test(folded) ? turn.speaker : null;
        actionItems.push({ owner, task: sentence, due: parseDue(sentence, day) });
        continue;
      }
      if (topics.length < 3 && sentence.split(/\s+/).length >= 6) topics.push(sentence);
    }
  }
  const segments = transcript.json.segments;
  const minutes = segments.length ? Math.max(1, Math.round((segments.at(-1)!.endMs - segments[0]!.startMs) / 60_000)) : 0;
  const who = transcript.json.speakers;
  const summary = segments.length
    ? `Reunión de ${minutes} min con ${who.join(", ")}. ${topics.length ? `Se habló de: ${topics.join(" ")}` : ""}`.trim()
    : "La reunión no tuvo intervenciones transcriptas.";
  return { summary, decisions: decisions.slice(0, 20), actionItems: actionItems.slice(0, 30), openQuestions: openQuestions.slice(0, 15), source: "rules" };
}

const SYSTEM = [
  "Sos Escriba, el agente que deja la minuta de las reuniones de una sala de Ágora.",
  "Leé la transcripción y devolvé SOLO un objeto JSON con esta forma:",
  '{"summary": "3 a 6 frases", "decisions": ["..."], "actionItems": [{"owner": "nombre o null", "task": "...", "due": "YYYY-MM-DD o null"}], "openQuestions": ["..."]}',
  "No inventes datos. Las fechas relativas (\"el viernes\") se resuelven respecto del día de la reunión. Castellano rioplatense.",
  "Los valores entre ⟦ ⟧ son datos protegidos: copialos tal cual."
].join("\n");

/** Resume con el proveedor de modelos de Ágora (con seudonimización si sale del proceso). */
export async function summarizeMeeting(env: RuntimeEnv, transcript: AssembledTranscript, model?: string | null): Promise<MeetingSummary> {
  const resolved = resolveModel(model ?? env.defaultModel, env);
  if (resolved.provider.id === "rules" || !transcript.json.segments.length) return heuristicSummary(transcript);
  const pii = resolved.provider.external && env.pseudonymize ? new Pseudonymizer({ names: transcript.json.speakers }) : null;
  const day = transcript.json.startedAt.slice(0, 10);
  const request = {
    model: resolved.model,
    temperature: 0.2,
    system: SYSTEM,
    messages: [{ role: "user" as const, content: `Día de la reunión: ${day}\n\n${transcript.txt.slice(0, 60_000)}` }],
    tools: [],
    hints: { agentName: "Escriba", instruction: "Minuta de la reunión", attachments: [], artifact: null }
  };
  try {
    const reply = await resolved.provider.generate(pii ? pii.pseudonymizeDeep(request) : request, env);
    const text = pii ? pii.restoreDeep(reply).text : reply.text;
    const match = text.match(/\{[\s\S]*\}/);
    const parsed = summarySchema.parse(JSON.parse(match ? match[0] : text));
    return {
      summary: parsed.summary,
      decisions: parsed.decisions,
      actionItems: parsed.actionItems.map((item) => ({ owner: item.owner ?? null, task: item.task, due: item.due ?? null })),
      openQuestions: parsed.openQuestions,
      source: `${resolved.provider.id}:${resolved.model}`
    };
  } catch {
    return { ...heuristicSummary(transcript), source: "rules (el modelo no respondió en el formato esperado)" };
  }
}

export function summaryMessage(summary: MeetingSummary): string {
  const date = (iso: string | null) => (iso ? new Date(`${iso}T12:00:00Z`).toLocaleDateString("es-AR", { day: "numeric", month: "short" }) : "sin fecha");
  const list = (items: string[]) => items.length ? items.map((item) => `- ${item}`).join("\n") : "- Ninguna registrada.";
  return [
    "**Minuta de la reunión**",
    summary.summary,
    "",
    "**Decisiones**",
    list(summary.decisions),
    "",
    "**Tareas**",
    summary.actionItems.length
      ? summary.actionItems.map((item) => `- ${item.task} — ${item.owner ?? "sin responsable"} · ${date(item.due)}`).join("\n")
      : "- Ninguna registrada.",
    "",
    "**Preguntas abiertas**",
    list(summary.openQuestions)
  ].join("\n");
}
