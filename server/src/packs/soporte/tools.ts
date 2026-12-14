import { z } from "zod";
import { badRequest } from "../../lib/errors.ts";
import { registerTool } from "../../modules/packs/index.ts";
import { bullets, md, round, table, today } from "../_shared/content.ts";
import { findArtifact, registerConnectorTool, saveArtifact, savedOutput } from "../_shared/tools.ts";
import { priorities } from "./artifacts.ts";

// --- Helpdesk simulado ------------------------------------------------------------------

export interface Ticket {
  id: string;
  subject: string;
  description: string;
  channel: "correo" | "chat" | "formulario" | "telefono";
  category: string;
  impact: number;
  urgency: number;
  createdAt: string;
  status: "open" | "resolved";
  vip?: boolean;
  resolution?: string;
}

export const MOCK_TICKETS: Ticket[] = [
  { id: "T-201", subject: "No puedo entrar al correo", description: "Desde esta mañana el correo me pide la contraseña en bucle.", channel: "chat", category: "acceso", impact: 2, urgency: 3, createdAt: "2026-11-27T08:10:00Z", status: "open" },
  { id: "T-202", subject: "Caída de la plataforma de cursos", description: "El campus no carga para ningún alumno; hay examen a las 12.", channel: "telefono", category: "plataforma_cursos", impact: 3, urgency: 3, createdAt: "2026-11-27T09:05:00Z", status: "open", vip: true },
  { id: "T-203", subject: "Factura con importe equivocado", description: "La factura de noviembre duplica una línea.", channel: "correo", category: "facturacion", impact: 1, urgency: 2, createdAt: "2026-11-26T15:30:00Z", status: "open" },
  { id: "T-204", subject: "Impresora de la sala 2 no imprime", description: "Atasco permanente.", channel: "formulario", category: "hardware", impact: 1, urgency: 1, createdAt: "2026-11-25T11:00:00Z", status: "open" },
  { id: "T-205", subject: "Wifi lento en la oficina", description: "Toda la planta navega lento desde ayer.", channel: "chat", category: "red", impact: 3, urgency: 2, createdAt: "2026-11-27T07:45:00Z", status: "open" },
  { id: "T-206", subject: "Cambio de grupo de matrícula", description: "Quiero pasar al turno de tarde.", channel: "correo", category: "matricula", impact: 1, urgency: 2, createdAt: "2026-11-26T10:00:00Z", status: "open" },
  { id: "R-101", subject: "Contraseña del correo en bucle", description: "Pide la contraseña todo el tiempo.", channel: "chat", category: "acceso", impact: 2, urgency: 3, createdAt: "2026-11-10T08:00:00Z", status: "resolved", resolution: "Cerrar sesión en todos los dispositivos, borrar la contraseña guardada del llavero y volver a entrar con la verificación en dos pasos." },
  { id: "R-102", subject: "No llegan los códigos de verificación", description: "El SMS de dos pasos no llega.", channel: "telefono", category: "acceso", impact: 2, urgency: 2, createdAt: "2026-11-12T09:00:00Z", status: "resolved", resolution: "Usar la app de autenticación en lugar del SMS; si no está configurada, pedir códigos de respaldo a Soporte IT." },
  { id: "R-103", subject: "Correo bloqueado tras cambio de contraseña", description: "Después de cambiar la contraseña el móvil no sincroniza.", channel: "correo", category: "acceso", impact: 2, urgency: 2, createdAt: "2026-11-15T12:00:00Z", status: "resolved", resolution: "Eliminar la cuenta del móvil y volver a agregarla con la contraseña nueva." },
  { id: "R-104", subject: "No veo el curso en el campus", description: "Me matriculé y no aparece el curso.", channel: "formulario", category: "plataforma_cursos", impact: 1, urgency: 2, createdAt: "2026-11-18T10:00:00Z", status: "resolved", resolution: "La matrícula tarda hasta 24 horas en sincronizar; si pasó más tiempo, Atención al Alumno la fuerza desde el panel." }
];

registerConnectorTool({
  id: "helpdesk.list_tickets",
  name: "Listar tickets",
  description: "Trae tickets del helpdesk por estado y categoría.",
  category: "soporte",
  connector: "helpdesk",
  risk: "read",
  input: z.object({ status: z.enum(["open", "resolved", "all"]).default("open"), category: z.string().max(80).optional(), limit: z.number().int().min(1).max(500).default(100) }),
  async mock(input) {
    const tickets = MOCK_TICKETS.filter((ticket) => (input.status === "all" || ticket.status === input.status) && (!input.category || ticket.category === input.category)).slice(0, input.limit);
    return { data: { tickets, total: tickets.length }, summary: `Traje ${tickets.length} tickets.` };
  }
});

registerConnectorTool({
  id: "helpdesk.get_ticket",
  name: "Ficha de ticket",
  description: "Trae un ticket del helpdesk con su historial.",
  category: "soporte",
  connector: "helpdesk",
  risk: "read",
  input: z.object({ ticketId: z.string().min(1).max(40) }),
  async mock(input) {
    const ticket = MOCK_TICKETS.find((item) => item.id === input.ticketId);
    if (!ticket) throw badRequest("ticket_not_found", `No encontramos el ticket ${input.ticketId}.`);
    return { data: { ticket }, summary: `Leí el ticket ${ticket.id}.` };
  }
});

registerConnectorTool({
  id: "helpdesk.escalate",
  name: "Escalar tickets",
  description: "Escala tickets a otro nivel o equipo (proveedor, nivel 2, guardia) en el helpdesk. Avisa fuera de Ágora: requiere aprobación.",
  category: "soporte",
  connector: "helpdesk",
  risk: "external",
  defaultEnabled: true,
  input: z.object({ ticketIds: z.array(z.string().min(1).max(40)).min(1).max(50), team: z.string().trim().min(1).max(80).default("nivel 2"), reason: z.string().max(2000).default("") }),
  async mock(input) {
    const unknown = input.ticketIds.filter((id) => !MOCK_TICKETS.some((ticket) => ticket.id === id));
    if (unknown.length) throw badRequest("ticket_not_found", `No encontramos: ${unknown.join(", ")}.`);
    return { data: { escalated: input.ticketIds, team: input.team }, summary: `Escalé ${input.ticketIds.length} tickets a ${input.team}.` };
  }
});

registerConnectorTool({
  id: "helpdesk.publish_article",
  name: "Publicar artículo en la base de conocimiento",
  description: "Publica un artículo aprobado en la base de conocimiento pública (clientes o alumnado). Es una publicación: requiere aprobación.",
  category: "soporte",
  connector: "helpdesk",
  risk: "publish",
  defaultEnabled: true,
  input: z.object({ artifactId: z.string().uuid() }),
  async mock(input, ctx) {
    const article = await findArtifact(ctx, "kb_article", input.artifactId);
    if (!article?.currentRevision) throw badRequest("no_kb_article", "No encontramos el artículo.");
    const content = article.currentRevision.content as Record<string, unknown>;
    const publishedAt = new Date().toISOString();
    const saved = await saveArtifact(ctx, {
      type: "kb_article", title: article.title, artifactId: article.id, note: "Publicado",
      content: { ...content, status: "published", publishedAt, summaryMarkdown: md(String(content.summaryMarkdown ?? ""), `_Publicado el ${publishedAt.slice(0, 10)}._`) }
    });
    return savedOutput(saved, { url: `https://ayuda.example.test/kb/${article.id}`, publishedAt }, `Publiqué «${article.title}».`);
  }
});

// --- Triage ------------------------------------------------------------------------------------

const IT_CATEGORIES = new Set(["acceso", "hardware", "red", "software", "plataforma_cursos"]);

const ticketInput = z.looseObject({
  id: z.string(), subject: z.string(), category: z.string().default("otros"), impact: z.number().int().min(1).max(3).default(1),
  urgency: z.number().int().min(1).max(3).default(1), createdAt: z.string(), channel: z.string().optional(), vip: z.boolean().optional()
});

/** Matriz ITIL impacto × urgencia (3 = alto). */
export function priorityOf(impact: number, urgency: number): (typeof priorities)[number] {
  const sum = impact + urgency;
  return sum >= 6 ? "P1" : sum === 5 ? "P2" : sum === 4 ? "P3" : "P4";
}

registerTool({
  id: "support.triage_tickets",
  name: "Triage de tickets",
  description: "Prioriza tickets con la matriz impacto × urgencia (ITIL), asigna equipo, calcula el SLA y marca los que hay que escalar.",
  category: "soporte",
  risk: "write",
  input: z.object({
    tickets: z.array(ticketInput).max(1000),
    slaHours: z.object({ P1: z.number().min(0).default(4), P2: z.number().min(0).default(8), P3: z.number().min(0).default(24), P4: z.number().min(0).default(72) }).default({ P1: 4, P2: 8, P3: 24, P4: 72 }),
    asOf: z.string().optional()
  }),
  async handler(input, ctx) {
    const now = input.asOf ? Date.parse(input.asOf) : Date.now();
    const tickets = input.tickets.map((ticket) => {
      const priority = priorityOf(ticket.impact, ticket.urgency);
      const slaHours = input.slaHours[priority];
      const due = Date.parse(ticket.createdAt) + slaHours * 3_600_000;
      const breached = Number.isFinite(due) && due < now;
      return {
        id: ticket.id, subject: ticket.subject.slice(0, 300), channel: ticket.channel, category: ticket.category, impact: ticket.impact, urgency: ticket.urgency,
        priority, slaHours, dueAt: Number.isFinite(due) ? new Date(due).toISOString() : "", breached,
        team: IT_CATEGORIES.has(ticket.category) ? "Soporte IT" : "Atención al Cliente/Alumno",
        escalate: priority === "P1" || (priority === "P2" && Boolean(ticket.vip))
      };
    }).sort((a, b) => a.priority.localeCompare(b.priority) || a.dueAt.localeCompare(b.dueAt));
    const counts = Object.fromEntries(priorities.map((priority) => [priority, tickets.filter((ticket) => ticket.priority === priority).length]));
    const byCategory = new Map<string, number>();
    for (const ticket of tickets) byCategory.set(ticket.category, (byCategory.get(ticket.category) ?? 0) + 1);
    const themes = [...byCategory.entries()].filter(([, count]) => count >= 2).map(([category, count]) => `${category}: ${count} tickets`);
    const escalate = tickets.filter((ticket) => ticket.escalate).map((ticket) => ticket.id);
    const breached = tickets.filter((ticket) => ticket.breached).length;
    const date = today();
    const summaryMarkdown = md(
      `## Triage ${date}`,
      `P1: ${counts.P1} · P2: ${counts.P2} · P3: ${counts.P3} · P4: ${counts.P4} · SLA vencido: ${breached}`,
      table(["Ticket", "Asunto", "Prioridad", "Equipo", "Vence", "Escalar"], tickets.map((ticket) => [
        ticket.id, ticket.subject, ticket.priority, ticket.team, ticket.dueAt.slice(0, 16).replace("T", " "), ticket.escalate ? "sí" : ""
      ])),
      themes.length ? `### Temas repetidos\n${bullets(themes)}` : null
    );
    const saved = await saveArtifact(ctx, {
      type: "ticket_digest", title: `Triage ${date}`, note: "Triage",
      content: { date, tickets, counts, breachedSla: breached, themes, summaryMarkdown }
    });
    return savedOutput(saved, { p1Count: counts.P1 ?? 0, escalate, escalateCount: escalate.length, breached, markdown: summaryMarkdown },
      `Triage de ${tickets.length} tickets: ${counts.P1} P1, ${escalate.length} para escalar.`);
  }
});

// --- Base de conocimiento ----------------------------------------------------------------------

registerTool({
  id: "support.draft_kb_article",
  name: "Artículo desde tickets resueltos",
  description: "Agrupa tickets resueltos por tema y, si un tema se repite lo suficiente, redacta el artículo de la base de conocimiento con síntomas y pasos.",
  category: "soporte",
  risk: "write",
  input: z.object({
    tickets: z.array(ticketInput.extend({ resolution: z.string().optional(), description: z.string().optional() })).max(1000),
    category: z.string().max(80).optional(),
    minTickets: z.number().int().min(1).max(50).default(2),
    audience: z.enum(["interno", "cliente", "alumno"]).default("cliente")
  }),
  async handler(input, ctx) {
    const resolved = input.tickets.filter((ticket) => ticket.resolution);
    const groups = new Map<string, typeof resolved>();
    for (const ticket of resolved) groups.set(ticket.category, [...(groups.get(ticket.category) ?? []), ticket]);
    const [category, group] = input.category
      ? [input.category, groups.get(input.category) ?? []]
      : [...groups.entries()].sort((a, b) => b[1].length - a[1].length)[0] ?? ["", []];
    if (group.length < input.minTickets) {
      throw badRequest("not_enough_tickets", `No hay suficientes tickets resueltos del mismo tema (mínimo ${input.minTickets}) para un artículo.`);
    }
    const steps = group.map((ticket) => ticket.resolution!.trim());
    const symptoms = group.map((ticket) => ticket.subject);
    const problem = `Problemas de ${category.replace(/_/g, " ")}: ${symptoms[0]}`;
    const summaryMarkdown = md(
      `## ${problem}`,
      `### Síntomas\n${bullets(symptoms)}`,
      `### Qué hacer\n${steps.map((step, index) => `${index + 1}. ${step}`).join("\n")}`,
      `_Basado en ${group.length} tickets resueltos: ${group.map((ticket) => ticket.id).join(", ")}._`
    );
    const saved = await saveArtifact(ctx, {
      type: "kb_article", title: problem.slice(0, 140), note: "Borrador desde tickets resueltos",
      content: {
        audience: input.audience, category, problem, symptoms, steps, relatedTickets: group.map((ticket) => ticket.id),
        tags: [category], status: "draft", summaryMarkdown
      }
    });
    return savedOutput(saved, { category, tickets: group.length, markdown: summaryMarkdown }, `Artículo de ${category} con ${group.length} tickets.`);
  }
});

// --- CSAT -----------------------------------------------------------------------------------------

const MOCK_SURVEY = [
  { channel: "chat", score: 5 }, { channel: "chat", score: 4 }, { channel: "chat", score: 5 }, { channel: "chat", score: 2, comment: "Tardaron en responder" },
  { channel: "correo", score: 4 }, { channel: "correo", score: 3, comment: "Tuve que repetir el problema" }, { channel: "correo", score: 5 },
  { channel: "telefono", score: 5 }, { channel: "telefono", score: 1, comment: "Tardaron en responder" }, { channel: "formulario", score: 4 }
];

registerTool({
  id: "support.csat_report",
  name: "Informe de satisfacción (CSAT)",
  description: "Calcula el CSAT (respuestas 4–5 sobre 5) por canal, agrupa los motivos de insatisfacción y propone acciones.",
  category: "soporte",
  risk: "write",
  input: z.object({
    period: z.string().trim().min(1).max(40),
    target: z.number().min(0).max(100).default(85),
    responses: z.array(z.object({ channel: z.string().max(40), score: z.number().int().min(1).max(5), comment: z.string().max(1000).optional() })).max(10_000).optional()
  }),
  async handler(input, ctx) {
    const responses = input.responses ?? MOCK_SURVEY;
    const csatOf = (list: typeof responses) => (list.length ? round((list.filter((item) => item.score >= 4).length / list.length) * 100, 1) : 0);
    const channels = [...new Set(responses.map((item) => item.channel))];
    const byChannel = channels.map((channel) => {
      const list = responses.filter((item) => item.channel === channel);
      return { channel, responses: list.length, csat: csatOf(list) };
    });
    const themes = new Map<string, number>();
    for (const item of responses) if (item.score <= 3 && item.comment) themes.set(item.comment, (themes.get(item.comment) ?? 0) + 1);
    const detractorThemes = [...themes.entries()].sort((a, b) => b[1] - a[1]).map(([comment, count]) => `${comment} (${count})`);
    const csat = csatOf(responses);
    const actions = csat < input.target ? [{ action: "Revisar tiempos de primera respuesta en los canales bajo objetivo." }] : [];
    const summaryMarkdown = md(
      `## CSAT ${input.period}: ${csat} % (objetivo ${input.target} %)`,
      table(["Canal", "Respuestas", "CSAT"], byChannel.map((row) => [row.channel, row.responses, `${row.csat} %`])),
      detractorThemes.length ? `### Motivos de insatisfacción\n${bullets(detractorThemes)}` : null
    );
    const saved = await saveArtifact(ctx, {
      type: "csat_report", title: `CSAT ${input.period}`, note: "Informe CSAT",
      content: { period: input.period, responses: responses.length, csat, target: input.target, byChannel, detractorThemes, actions, summaryMarkdown }
    });
    return savedOutput(saved, { csat, belowTarget: csat < input.target, markdown: summaryMarkdown }, `CSAT ${csat} %.`);
  }
});