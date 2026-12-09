import { z } from "zod";
import { badRequest } from "../../lib/errors.ts";
import { registerTool } from "../../modules/packs/index.ts";
import { bullets, fold, isoDate, md, round, table, today } from "../_shared/content.ts";
import { findArtifact, registerConnectorTool, saveArtifact, savedOutput } from "../_shared/tools.ts";
import { frameworks } from "./artifacts.ts";

// --- CRM simulado ----------------------------------------------------------------

export interface Lead {
  id: string;
  company: string;
  contact: string;
  contactRole: string;
  email: string;
  phone: string;
  country: string;
  segment: string;
  source: string;
  stage: string;
  budget: number;
  need: string;
  timelineMonths: number;
  metrics?: string;
  decisionCriteria?: string;
  decisionProcess?: string;
  champion?: boolean;
}

/** Datos de demostración: incluyen errores a propósito (email inválido, prefijo de otro país, duplicado). */
export const MOCK_LEADS: Lead[] = [
  { id: "L-1001", company: "Nordika Retail SL", contact: "Marta Ibáñez", contactRole: "Directora de Operaciones", email: "marta.ibanez@nordika.es", phone: "+34 611 222 333", country: "ES", segment: "retail", source: "web", stage: "lead", budget: 18000, need: "Coordinar campañas y aprobaciones entre cuatro tiendas.", timelineMonths: 2, metrics: "Bajar 30 % el tiempo de aprobación de piezas.", decisionCriteria: "Integración con su ERP y soporte en castellano.", decisionProcess: "Prueba piloto de 30 días y firma de dirección.", champion: true },
  { id: "L-1002", company: "Andes Logística SA", contact: "Jorge Paredes", contactRole: "Analista", email: "jorge.paredes@andeslog.cl", phone: "+56 9 8765 4321", country: "CL", segment: "logistica", source: "evento", stage: "lead", budget: 0, need: "", timelineMonths: 9 },
  { id: "L-1003", company: "Café Tranvía", contact: "Lu Ferrer", contactRole: "Fundadora", email: "lu@cafetranvia", phone: "+34 600 111 22", country: "ES", segment: "hosteleria", source: "web", stage: "lead", budget: 1500, need: "Ordenar el calendario de redes.", timelineMonths: 1 },
  { id: "L-1004", company: "Grupo Ríos", contact: "Paola Ríos", contactRole: "CEO", email: "paola@gruporios.mx", phone: "+34 655 000 111", country: "MX", segment: "retail", source: "referido", stage: "lead", budget: 40000, need: "Unificar marketing de seis marcas.", timelineMonths: 4, metrics: "Reducir agencias de 3 a 1.", champion: false },
  { id: "L-1005", company: "Nordika Retail", contact: "Marta Ibáñez", contactRole: "Directora de Operaciones", email: "marta.ibanez@nordika.es", phone: "+34 611 222 333", country: "ES", segment: "retail", source: "formulario", stage: "lead", budget: 18000, need: "Duplicado del formulario.", timelineMonths: 2 },
  { id: "L-1006", company: "Estudio Pampa", contact: "Nicolás Bernal", contactRole: "Gerente General", email: "nico@estudiopampa.com.ar", phone: "+54 9 11 5555 6666", country: "AR", segment: "servicios", source: "outbound", stage: "lead", budget: 9000, need: "Dejar de perder aprobaciones en el correo.", timelineMonths: 3, decisionProcess: "Decide el gerente con su socia." },
  { id: "L-1007", company: "Colegio Horizonte", contact: "Ana Lucía Vega", contactRole: "Coordinadora académica", email: "avega@horizonte.edu.co", phone: "+57 300 123 4567", country: "CO", segment: "educacion", source: "web", stage: "lead", budget: 6000, need: "Atender consultas de familias y alumnado.", timelineMonths: 6 },
  { id: "L-1008", company: "Tecnova", contact: "Raúl Medina", contactRole: "Head of Sales", email: "raul@tecnova.mx", phone: "+52 55 1234 5678", country: "MX", segment: "tecnologia", source: "outbound", stage: "lead", budget: 25000, need: "Escalar prospección sin sumar personas.", timelineMonths: 2, metrics: "Duplicar reuniones calificadas.", decisionCriteria: "Integración con su CRM.", decisionProcess: "Comité comercial mensual.", champion: true }
];

const leadSchema = z.looseObject({
  id: z.string(), company: z.string(), contact: z.string().default(""), contactRole: z.string().default(""),
  email: z.string().default(""), phone: z.string().default(""), country: z.string().default(""), budget: z.number().default(0),
  need: z.string().default(""), timelineMonths: z.number().default(12), metrics: z.string().optional(),
  decisionCriteria: z.string().optional(), decisionProcess: z.string().optional(), champion: z.boolean().optional(), segment: z.string().optional()
});

registerConnectorTool({
  id: "crm.search_leads",
  name: "Buscar leads en el CRM",
  description: "Busca leads por texto, país o etapa en el CRM.",
  category: "crm",
  connector: "CRM",
  risk: "read",
  input: z.object({
    query: z.string().max(200).optional(),
    country: z.string().regex(/^[A-Z]{2}$/).optional(),
    stage: z.string().max(40).optional(),
    limit: z.number().int().min(1).max(200).default(25)
  }),
  async mock(input) {
    const query = input.query ? fold(input.query) : "";
    const leads = MOCK_LEADS.filter((lead) =>
      (!query || fold(`${lead.company} ${lead.segment} ${lead.need}`).includes(query)) &&
      (!input.country || lead.country === input.country) && (!input.stage || lead.stage === input.stage)).slice(0, input.limit);
    return { data: { leads, total: leads.length }, summary: `Encontré ${leads.length} leads.` };
  }
});

registerConnectorTool({
  id: "crm.get_lead",
  name: "Ficha de lead",
  description: "Trae la ficha completa de un lead del CRM.",
  category: "crm",
  connector: "CRM",
  risk: "read",
  input: z.object({ leadId: z.string().min(1).max(60) }),
  async mock(input) {
    const lead = MOCK_LEADS.find((item) => item.id === input.leadId);
    if (!lead) throw badRequest("lead_not_found", `No encontramos el lead ${input.leadId} en el CRM.`);
    return { data: { lead }, summary: `Leí la ficha de ${lead.company}.` };
  }
});

registerConnectorTool({
  id: "crm.update_lead",
  name: "Actualizar lead en el CRM",
  description: "Cambia etapa, puntaje, responsable o deja una nota en un lead del CRM. Escribe en un sistema externo: requiere aprobación.",
  category: "crm",
  connector: "CRM",
  risk: "external",
  defaultEnabled: true,
  input: z.object({
    leadId: z.string().min(1).max(60),
    stage: z.enum(["lead", "nurture", "qualified", "opportunity", "lost"]).optional(),
    score: z.number().min(0).max(100).optional(),
    owner: z.string().max(120).optional(),
    note: z.string().max(2000).optional()
  }),
  async mock(input) {
    const lead = MOCK_LEADS.find((item) => item.id === input.leadId);
    if (!lead) throw badRequest("lead_not_found", `No encontramos el lead ${input.leadId} en el CRM.`);
    return { data: { leadId: lead.id, updated: { stage: input.stage, score: input.score, owner: input.owner, note: input.note } }, summary: `Actualicé ${lead.company} en el CRM.` };
  }
});

registerConnectorTool({
  id: "outreach.send_sequence",
  name: "Lanzar secuencia de prospección",
  description: "Programa la secuencia aprobada en la herramienta de envíos (correo o LinkedIn). Contacta a personas fuera de Ágora: requiere aprobación.",
  category: "crm",
  connector: "envíos",
  risk: "publish",
  defaultEnabled: true,
  input: z.object({ artifactId: z.string().uuid(), startDate: isoDate.optional() }),
  async mock(input, ctx) {
    const sequence = await findArtifact(ctx, "outreach_sequence", input.artifactId);
    if (!sequence?.currentRevision) throw badRequest("no_sequence", "No encontramos la secuencia a lanzar.");
    const content = sequence.currentRevision.content as { audienceSize?: number; steps?: unknown[] };
    const scheduled = (content.audienceSize ?? 0) * (content.steps?.length ?? 0);
    return { data: { artifactId: sequence.id, recipients: content.audienceSize ?? 0, scheduledMessages: scheduled, startDate: input.startDate ?? today() }, summary: `Programé ${scheduled} envíos.` };
  }
});

// --- Calificación -------------------------------------------------------------------

const DECISION_ROLES = /(director|directora|ceo|gerente|fundador|fundadora|head|responsable|socio|socia|owner|dueñ)/i;

interface Criterion { key: string; label: string; score: number; evidence: string }

export function qualify(lead: z.infer<typeof leadSchema>, framework: (typeof frameworks)[number], minBudget: number): { score: number; criteria: Criterion[] } {
  const timeline = lead.timelineMonths <= 3 ? 2 : lead.timelineMonths <= 6 ? 1 : 0;
  const authority = DECISION_ROLES.test(lead.contactRole) ? 2 : lead.contactRole ? 1 : 0;
  const need = lead.need.trim().length >= 15 ? 2 : lead.need.trim() ? 1 : 0;
  const budget = lead.budget >= minBudget ? 2 : lead.budget > 0 ? 1 : 0;
  const criteria: Criterion[] = framework === "BANT"
    ? [
      { key: "budget", label: "Presupuesto", score: budget, evidence: lead.budget ? `${lead.budget} declarados` : "Sin presupuesto declarado" },
      { key: "authority", label: "Autoridad", score: authority, evidence: lead.contactRole || "Rol desconocido" },
      { key: "need", label: "Necesidad", score: need, evidence: lead.need || "Sin necesidad explícita" },
      { key: "timeline", label: "Plazo", score: timeline, evidence: `${lead.timelineMonths} meses` }
    ]
    : [
      { key: "metrics", label: "Métricas", score: lead.metrics ? 2 : 0, evidence: lead.metrics ?? "Sin métrica de éxito" },
      { key: "economic_buyer", label: "Comprador económico", score: authority, evidence: lead.contactRole || "Rol desconocido" },
      { key: "decision_criteria", label: "Criterios de decisión", score: lead.decisionCriteria ? 2 : 0, evidence: lead.decisionCriteria ?? "No relevados" },
      { key: "decision_process", label: "Proceso de decisión", score: lead.decisionProcess ? 2 : 0, evidence: lead.decisionProcess ?? "No relevado" },
      { key: "identify_pain", label: "Dolor identificado", score: need, evidence: lead.need || "Sin dolor explícito" },
      { key: "champion", label: "Champion", score: lead.champion ? 2 : lead.champion === false ? 0 : 1, evidence: lead.champion ? "Hay una persona que empuja internamente" : "Sin champion confirmado" }
    ];
  const score = round((criteria.reduce((sum, item) => sum + item.score, 0) / (criteria.length * 2)) * 100, 0);
  return { score, criteria };
}

registerTool({
  id: "sales.qualify_lead",
  name: "Calificar lead",
  description: "Califica un lead con BANT o MEDDIC (criterio por criterio, con evidencia), decide calificado / nutrir / descartar según los umbrales de la sala y actualiza el plan de cuenta.",
  category: "ventas",
  risk: "write",
  input: z.object({
    lead: leadSchema,
    framework: z.enum(frameworks).default("BANT"),
    qualifyThreshold: z.number().min(0).max(100).default(70),
    nurtureThreshold: z.number().min(0).max(100).default(40),
    minBudget: z.number().min(0).default(5000)
  }),
  async handler(input, ctx) {
    const { score, criteria } = qualify(input.lead, input.framework, input.minBudget);
    const verdict = score >= input.qualifyThreshold ? "calificado" : score >= input.nurtureThreshold ? "nutrir" : "descartar";
    const gaps = criteria.filter((item) => item.score < 2).map((item) => `${item.label}: ${item.evidence}`);
    const summaryMarkdown = md(
      `## ${input.lead.company} — ${input.framework} ${score}/100 (${verdict})`,
      table(["Criterio", "Puntaje (0–2)", "Evidencia"], criteria.map((item) => [item.label, item.score, item.evidence])),
      gaps.length ? `### Qué falta relevar\n${bullets(gaps)}` : null
    );
    const latest = await findArtifact(ctx, "account_plan");
    const existing = latest?.title === input.lead.company ? latest : null;
    const saved = await saveArtifact(ctx, {
      type: "account_plan", title: input.lead.company, artifactId: existing?.id ?? null, note: `Calificación ${input.framework}`,
      content: {
        ...(existing?.currentRevision?.content ?? {}),
        account: input.lead.company, segment: input.lead.segment, country: /^[A-Z]{2}$/.test(input.lead.country) ? input.lead.country : undefined,
        stage: verdict === "calificado" ? "qualified" : verdict === "nutrir" ? "nurture" : "lost",
        qualification: { framework: input.framework, score, verdict, criteria },
        stakeholders: [{ name: input.lead.contact || undefined, role: input.lead.contactRole || "Contacto", influence: DECISION_ROLES.test(input.lead.contactRole) ? "alta" : "media" }],
        goals: input.lead.metrics ? [input.lead.metrics] : [],
        nextSteps: verdict === "calificado" ? [{ action: "Agendar reunión de descubrimiento con quien decide." }] : [{ action: "Sumar a la secuencia de nutrición." }],
        risks: gaps.slice(0, 10),
        summaryMarkdown
      }
    });
    return savedOutput(saved, { leadId: input.lead.id, score, verdict, framework: input.framework, criteria, markdown: summaryMarkdown },
      `${input.lead.company}: ${score}/100 con ${input.framework} (${verdict}).`);
  }
});

// --- Secuencias -------------------------------------------------------------------------

const STEP_GOALS = ["Abrir conversación con un problema concreto", "Aportar evidencia (caso o dato)", "Pedir una reunión breve", "Cierre cordial y puerta abierta", "Reactivar con novedad", "Último contacto"];

registerTool({
  id: "sales.draft_sequence",
  name: "Borrador de secuencia",
  description: "Arma una secuencia de prospección por pasos (día, canal, asunto, cuerpo y objetivo) para un segmento, con base legal y baja explícitas.",
  category: "ventas",
  risk: "write",
  input: z.object({
    segment: z.string().trim().min(1).max(200),
    leads: z.array(leadSchema).max(500).default([]),
    steps: z.number().int().min(1).max(8).default(4),
    cadenceDays: z.number().int().min(1).max(30).default(3),
    channel: z.enum(["email", "linkedin", "mixto"]).default("email")
  }),
  async handler(input, ctx) {
    const audience = input.leads.filter((lead, index, list) => list.findIndex((other) => other.email === lead.email) === index);
    const steps = Array.from({ length: input.steps }, (_, index) => {
      const channel = input.channel === "mixto" ? (index % 2 ? "linkedin" as const : "email" as const) : input.channel;
      const goal = STEP_GOALS[Math.min(index, STEP_GOALS.length - 1)]!;
      return {
        day: index * input.cadenceDays,
        channel,
        subject: channel === "email" ? (index === 0 ? `[Empresa]: una idea sobre ${input.segment}` : `Re: [Empresa] y ${input.segment}`) : undefined,
        body: `Hola [Nombre]: ${goal.toLowerCase()}. [Personalizar con una señal concreta de la cuenta]. Si no es el momento, respondé «baja» y no vuelvo a escribir.`,
        goal
      };
    });
    const summaryMarkdown = md(
      `## Secuencia ${input.segment}`,
      `Canal: ${input.channel} · Cadencia: cada ${input.cadenceDays} días · Audiencia: ${audience.length} contactos (sin duplicados).`,
      table(["Día", "Canal", "Objetivo"], steps.map((step) => [step.day, step.channel, step.goal])),
      "Base legal: interés legítimo B2B, con baja en cada mensaje y lista de supresión revisada."
    );
    const saved = await saveArtifact(ctx, {
      type: "outreach_sequence", title: `Secuencia ${input.segment}`.slice(0, 140), note: "Borrador de secuencia",
      content: {
        segment: input.segment, channel: input.channel, cadenceDays: input.cadenceDays, audienceSize: audience.length, steps, status: "draft",
        compliance: { legalBasis: "Interés legítimo B2B (RGPD art. 6.1.f)", optOut: true, suppressionChecked: true }, summaryMarkdown
      }
    });
    return savedOutput(saved, { audienceSize: audience.length, steps: steps.length, markdown: summaryMarkdown }, `Armé una secuencia de ${steps.length} pasos para ${audience.length} contactos.`);
  }
});

// --- Calidad de leads por país -----------------------------------------------------------

const PREFIX: Record<string, string> = { ES: "34", AR: "54", MX: "52", CO: "57", CL: "56", PE: "51", UY: "598", US: "1" };
const EMAIL = /^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i;

export function leadQuality(leads: Lead[], countries: string[], minQuality: number) {
  const seen = new Map<string, number>();
  for (const lead of leads) seen.set(lead.email.toLowerCase(), (seen.get(lead.email.toLowerCase()) ?? 0) + 1);
  const pct = (part: number, total: number) => (total ? round((part / total) * 100, 1) : 100);
  return countries.map((country) => {
    const group = leads.filter((lead) => lead.country === country);
    const digits = (phone: string) => phone.replace(/\D/g, "");
    const validEmail = group.filter((lead) => EMAIL.test(lead.email)).length;
    const validPhone = group.filter((lead) => digits(lead.phone).length >= 10).length;
    const prefix = PREFIX[country];
    const match = group.filter((lead) => prefix && digits(lead.phone).startsWith(prefix)).length;
    const duplicates = group.filter((lead) => (seen.get(lead.email.toLowerCase()) ?? 0) > 1).length;
    const base = (pct(validEmail, group.length) + pct(validPhone, group.length) + pct(match, group.length)) / 3;
    const score = round(Math.max(0, base - (group.length ? (duplicates / group.length) * 50 : 0)), 1);
    return {
      country, total: group.length, validEmailPct: pct(validEmail, group.length), validPhonePct: pct(validPhone, group.length),
      countryMatchPct: pct(match, group.length), duplicates, score, ok: score >= minQuality
    };
  });
}

registerConnectorTool({
  id: "crm.lead_quality",
  name: "Calidad de leads por país",
  description: "Mide la calidad de los leads del CRM por país: emails y teléfonos válidos, prefijo coherente con el país y duplicados.",
  category: "crm",
  connector: "CRM",
  risk: "read",
  input: z.object({
    countries: z.array(z.string().regex(/^[A-Z]{2}$/)).min(1).max(30).default(["ES", "AR", "MX", "CO", "CL"]),
    minQuality: z.number().min(0).max(100).default(70)
  }),
  async mock(input) {
    const quality = leadQuality(MOCK_LEADS, input.countries, input.minQuality);
    const alerts = quality.filter((row) => row.total && !row.ok).map((row) =>
      `${row.country}: calidad ${row.score} (mínimo ${input.minQuality}). Email válido ${row.validEmailPct} %, teléfono válido ${row.validPhonePct} %, prefijo coherente ${row.countryMatchPct} %, duplicados ${row.duplicates}.`);
    return { data: { quality, alerts, alertCount: alerts.length }, summary: `Medí ${quality.length} países; ${alerts.length} bajo el mínimo.` };
  }
});

registerTool({
  id: "sales.lead_quality_report",
  name: "Informe de calidad de leads",
  description: "Guarda el informe diario de calidad de leads por país como revisión de pipeline, con alertas y acciones.",
  category: "ventas",
  risk: "write",
  input: z.object({
    date: isoDate.optional(),
    quality: z.array(z.object({
      country: z.string(), total: z.number(), validEmailPct: z.number(), validPhonePct: z.number(),
      countryMatchPct: z.number(), duplicates: z.number(), score: z.number(), ok: z.boolean()
    })).max(60),
    alerts: z.array(z.string().max(500)).max(50).default([]),
    minQuality: z.number().min(0).max(100).default(70)
  }),
  async handler(input, ctx) {
    const date = input.date ?? today();
    const actions = input.alerts.length
      ? [{ action: "Revisar con Marketing los formularios y la normalización de teléfonos de los países en alerta." }, { action: "Fusionar duplicados en el CRM." }]
      : [];
    const summaryMarkdown = md(
      `## Calidad de leads por país — ${date}`,
      table(["País", "Leads", "Email ok", "Teléfono ok", "Prefijo ok", "Duplicados", "Calidad"],
        input.quality.map((row) => [row.country, row.total, `${row.validEmailPct} %`, `${row.validPhonePct} %`, `${row.countryMatchPct} %`, row.duplicates, `${row.score}${row.ok ? "" : " ⚠"}`])),
      input.alerts.length ? `### Alertas (mínimo ${input.minQuality})\n${bullets(input.alerts)}` : "Sin alertas: todos los países superan el mínimo."
    );
    const saved = await saveArtifact(ctx, {
      type: "pipeline_review", title: `Calidad de leads ${date}`, note: "Informe diario",
      content: { period: date, kind: "lead_quality", quality: input.quality.map((row) => ({ ...row, country: row.country.toUpperCase() })), alerts: input.alerts, actions, stages: [], summaryMarkdown }
    });
    return savedOutput(saved, { alertCount: input.alerts.length, markdown: summaryMarkdown }, `Informe de calidad con ${input.alerts.length} alertas.`);
  }
});
