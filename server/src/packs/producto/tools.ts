import { z } from "zod";
import { requireRoomAccess } from "../../lib/access.ts";
import { badRequest } from "../../lib/errors.ts";
import type { Runtime } from "../../modules/jobs/runtime.ts";
import { registerTool } from "../../modules/packs/index.ts";
import { getWorkflowTemplate } from "../../modules/workflows/registry.ts";
import { startRun } from "../../modules/workflows/service.ts";
import { bullets, fold, md, round, table } from "../_shared/content.ts";
import { findArtifact, onBehalfOf, saveArtifact, savedOutput } from "../_shared/tools.ts";

// --- Síntesis de investigación ----------------------------------------------------------------

export const MOCK_INTERVIEWS = [
  { participant: "Participante 1", segment: "estudio creativo", text: "Las aprobaciones se pierden en el correo y nadie sabe cuál es la última versión del archivo." },
  { participant: "Participante 2", segment: "retail", text: "Coordinar a cuatro tiendas es imposible; cada una pide cambios por WhatsApp y las aprobaciones tardan días." },
  { participant: "Participante 3", segment: "educación", text: "Buscar el archivo correcto en Drive me lleva media mañana. Tampoco sé quién aprobó qué." },
  { participant: "Participante 4", segment: "estudio creativo", text: "El precio por usuario nos castiga: tenemos muchos colaboradores externos que entran una vez al mes." },
  { participant: "Participante 5", segment: "retail", text: "Necesitamos que se conecte con el ERP y con el CRM; si no, cargamos todo dos veces." },
  { participant: "Participante 6", segment: "servicios", text: "Al principio no entendíamos cómo empezar; la primera semana fue confusa y casi abandonamos." }
];

const THEMES: Array<{ theme: string; pattern: RegExp; insight: string; opportunity: string; impact: number; effort: number }> = [
  { theme: "Aprobaciones", pattern: /(aprobac|aprob[oó]|quien aprobo|version)/, insight: "Las aprobaciones se pierden entre canales y no hay rastro de quién aprobó qué versión.", opportunity: "Aprobaciones con rastro por versión", impact: 3, effort: 2 },
  { theme: "Búsqueda de archivos", pattern: /(buscar|archivo correcto|drive|ultima version)/, insight: "Encontrar el archivo vigente consume tiempo y genera errores.", opportunity: "Archivo vigente siempre a mano en la sala", impact: 2, effort: 1.5 },
  { theme: "Coordinación", pattern: /(coordinar|whatsapp|cada una|tiendas)/, insight: "La coordinación entre sedes o equipos ocurre fuera de la herramienta.", opportunity: "Pedidos de cambio centralizados por sede", impact: 2, effort: 2 },
  { theme: "Integraciones", pattern: /(erp|crm|conect|dos veces)/, insight: "Sin integración con ERP/CRM, el equipo carga datos dos veces.", opportunity: "Integración con CRM y ERP", impact: 2, effort: 4 },
  { theme: "Precio", pattern: /(precio|por usuario|castiga)/, insight: "El precio por usuario penaliza a equipos con colaboradores ocasionales.", opportunity: "Plan para colaboradores ocasionales", impact: 1, effort: 1 },
  { theme: "Onboarding", pattern: /(empezar|primera semana|confus|abandon)/, insight: "La primera semana es confusa y hay riesgo de abandono.", opportunity: "Onboarding guiado de la primera semana", impact: 2, effort: 1 }
];

const note = z.object({ participant: z.string().trim().min(1).max(120), segment: z.string().max(80).optional(), text: z.string().trim().min(1).max(20_000) });

registerTool({
  id: "product.synthesize_research",
  name: "Síntesis de investigación",
  description: "Codifica notas de entrevistas por tema (análisis temático), cuenta la evidencia por hallazgo, extrae citas y propone oportunidades con estimación RICE inicial.",
  category: "producto",
  risk: "write",
  input: z.object({
    question: z.string().trim().min(1).max(400),
    notes: z.array(note).max(500).optional(),
    minEvidence: z.number().int().min(1).max(50).default(2),
    reachPerParticipant: z.number().min(1).max(100_000).default(50)
  }),
  async handler(input, ctx) {
    const notes = input.notes ?? MOCK_INTERVIEWS;
    const insights = THEMES.map((theme) => {
      const matches = notes.filter((item) => theme.pattern.test(fold(item.text)));
      return { theme, matches };
    }).filter(({ matches }) => matches.length >= input.minEvidence)
      .sort((a, b) => b.matches.length - a.matches.length)
      .map(({ theme, matches }, index) => ({
        id: `i${index + 1}`, theme: theme.theme, insight: theme.insight, evidence: matches.length,
        segments: [...new Set(matches.map((item) => item.segment).filter((value): value is string => Boolean(value)))],
        quotes: matches.slice(0, 3).map((item) => `«${item.text.slice(0, 380)}»`),
        meta: theme
      }));
    const opportunities = insights.map((item, index) => ({
      id: `o${index + 1}`, title: item.meta.opportunity, insightIds: [item.id], reach: item.evidence * input.reachPerParticipant,
      impact: item.meta.impact, confidence: Math.min(100, 40 + item.evidence * 15), effort: item.meta.effort
    }));
    const summaryMarkdown = md(
      `## Síntesis: ${input.question}`,
      `${notes.length} entrevistas · análisis temático · hallazgos con al menos ${input.minEvidence} evidencias.`,
      table(["Hallazgo", "Evidencia", "Segmentos"], insights.map((item) => [`${item.theme}: ${item.insight}`, item.evidence, item.segments.join(", ")])),
      opportunities.length ? `### Oportunidades\n${bullets(opportunities.map((item) => item.title))}` : "Sin temas con evidencia suficiente: ampliar la muestra."
    );
    const saved = await saveArtifact(ctx, {
      type: "research_synthesis", title: `Síntesis: ${input.question}`, note: "Síntesis de entrevistas",
      content: {
        question: input.question, method: "Análisis temático de entrevistas", participants: notes.length,
        interviewees: notes.map((item) => ({ name: item.participant, segment: item.segment })),
        insights: insights.map(({ meta: _meta, ...item }) => item), opportunities,
        recommendations: opportunities.slice(0, 3).map((item) => `Validar «${item.title}» con un prototipo antes de comprometer desarrollo.`),
        summaryMarkdown
      }
    });
    return savedOutput(saved, { insightCount: insights.length, opportunities, markdown: summaryMarkdown }, `${insights.length} hallazgos y ${opportunities.length} oportunidades.`);
  }
});

// --- Roadmap (RICE) ------------------------------------------------------------------------------

const candidate = z.object({
  id: z.string().max(40).optional(),
  title: z.string().trim().min(1).max(200),
  problem: z.string().max(600).optional(),
  reach: z.number().min(0),
  impact: z.number().min(0).max(3),
  confidence: z.number().min(0).max(100),
  effort: z.number().positive()
});

export const rice = (item: { reach: number; impact: number; confidence: number; effort: number }) => round((item.reach * item.impact * (item.confidence / 100)) / item.effort, 1);

registerTool({
  id: "product.prioritize_roadmap",
  name: "Priorizar roadmap (RICE)",
  description: "Prioriza iniciativas con RICE (alcance × impacto × confianza ÷ esfuerzo) y las ordena en ahora / después / más adelante.",
  category: "producto",
  risk: "write",
  input: z.object({ items: z.array(candidate).min(1).max(200), horizon: z.string().max(80).default("Próximo trimestre"), nowSlots: z.number().int().min(1).max(20).default(3), nextSlots: z.number().int().min(0).max(20).default(3) }),
  async handler(input, ctx) {
    const items = input.items.map((item, index) => ({ ...item, id: item.id ?? `r${index + 1}`, rice: rice(item) }))
      .sort((a, b) => b.rice - a.rice)
      .map((item, index) => ({ ...item, bucket: index < input.nowSlots ? "ahora" as const : index < input.nowSlots + input.nextSlots ? "despues" as const : "mas_adelante" as const }));
    const summaryMarkdown = md(
      `## Roadmap ${input.horizon} (RICE)`,
      table(["Iniciativa", "Alcance", "Impacto", "Confianza", "Esfuerzo", "RICE", "Cuándo"], items.map((item) => [
        item.title, item.reach, item.impact, `${item.confidence} %`, item.effort, item.rice, item.bucket.replace("_", " ")
      ]))
    );
    const saved = await saveArtifact(ctx, {
      type: "roadmap", title: `Roadmap ${input.horizon}`, note: "Priorización RICE",
      content: { horizon: input.horizon, method: "RICE", items, summaryMarkdown }
    });
    return savedOutput(saved, { top: items.filter((item) => item.bucket === "ahora").map((item) => item.title), markdown: summaryMarkdown }, `Prioricé ${items.length} iniciativas.`);
  }
});

// --- PRD ---------------------------------------------------------------------------------------

const lines = (value: string | undefined) => (value ?? "").split(/\r?\n|;/).map((line) => line.replace(/^\s*[-*•\d.)]+\s*/, "").trim()).filter(Boolean);

registerTool({
  id: "product.draft_prd",
  name: "Borrador de PRD",
  description: "Arma el PRD: problema, objetivos, no-objetivos, requisitos priorizados (MoSCoW), criterios de aceptación y métricas de éxito.",
  category: "producto",
  risk: "write",
  input: z.object({
    title: z.string().trim().min(1).max(140),
    problem: z.string().trim().min(1).max(2000),
    goals: z.string().max(4000).optional(),
    requirements: z.string().max(8000).optional(),
    criteria: z.string().max(8000).optional(),
    metrics: z.string().max(2000).optional(),
    nonGoals: z.string().max(2000).optional()
  }),
  async handler(input, ctx) {
    const requirements = lines(input.requirements);
    const criteria = lines(input.criteria);
    const prd = {
      problem: input.problem,
      goals: lines(input.goals).length ? lines(input.goals) : [`Resolver: ${input.problem.slice(0, 380)}`],
      nonGoals: lines(input.nonGoals),
      requirements: (requirements.length ? requirements : ["[Completar requisitos]"]).map((text, index) => ({
        id: `R${index + 1}`, text, priority: index < 3 ? "must" as const : index < 6 ? "should" as const : "could" as const
      })),
      acceptanceCriteria: criteria.length ? criteria : requirements.map((text) => `Dado el uso normal, cuando ${text.toLowerCase()}, entonces funciona sin errores.`).slice(0, 20),
      metrics: lines(input.metrics).map((line) => {
        const [name, target] = line.split(/:|→|->/).map((part) => part.trim());
        return { name: name!.slice(0, 200), target: (target || "[definir meta]").slice(0, 80) };
      }),
      openQuestions: requirements.length ? [] : ["Faltan los requisitos."]
    };
    if (!prd.acceptanceCriteria.length) prd.acceptanceCriteria = ["[Completar criterios de aceptación]"];
    const summaryMarkdown = md(
      `## PRD: ${input.title}`,
      `**Problema.** ${input.problem}`,
      `### Objetivos\n${bullets(prd.goals)}`,
      `### Requisitos\n${table(["Id", "Requisito", "Prioridad"], prd.requirements.map((item) => [item.id, item.text, item.priority]))}`,
      `### Criterios de aceptación\n${bullets(prd.acceptanceCriteria)}`,
      prd.metrics.length ? `### Métricas\n${bullets(prd.metrics.map((item) => `${item.name}: ${item.target}`))}` : null
    );
    const saved = await saveArtifact(ctx, { type: "prd", title: `PRD: ${input.title}`, note: "Borrador de PRD", content: { ...prd, status: "draft", summaryMarkdown } });
    return savedOutput(saved, { requirements: prd.requirements.length, markdown: summaryMarkdown }, `PRD con ${prd.requirements.length} requisitos.`);
  }
});

// --- Traspaso a AI Factory -------------------------------------------------------------------------

export const DELIVERY_WORKFLOW = "feature_delivery";

registerTool({
  id: "product.handoff_delivery",
  name: "Traspasar PRD a desarrollo",
  description: "Marca el PRD aprobado como en desarrollo y, si el pack AI Factory está instalado, arranca su flujo de entrega en la sala técnica donde la persona tiene acceso.",
  category: "producto",
  risk: "write",
  input: z.object({ artifactId: z.string().uuid(), targetRoomId: z.string().uuid().optional() }),
  async handler(input, ctx) {
    const prd = await findArtifact(ctx, "prd", input.artifactId);
    if (!prd?.currentRevision) throw badRequest("no_prd", "No encontramos el PRD.");
    const content = prd.currentRevision.content as { problem: string; requirements?: Array<{ text: string }>; acceptanceCriteria?: string[]; summaryMarkdown?: string };
    const template = getWorkflowTemplate(DELIVERY_WORKFLOW);
    const person = await onBehalfOf(ctx);
    let delivery: { workflow: string; roomId?: string; runId?: string; note?: string } = { workflow: DELIVERY_WORKFLOW };
    if (!template) {
      delivery.note = "El pack AI Factory no está instalado: el PRD queda listo para que el equipo técnico lo tome.";
    } else if (!person) {
      delivery.note = "No hay una persona responsable del traspaso.";
    } else {
      const actor = { orgId: ctx.actor.orgId, principal: person };
      let roomId = input.targetRoomId ?? null;
      if (!roomId) {
        const [row] = await ctx.db.query<{ room_id: string }>(
          `SELECT m.room_id FROM room_membership m
             JOIN agent_profile p ON p.agent_id = m.principal_id AND m.principal_type = 'agent'
             JOIN room_membership me ON me.room_id = m.room_id AND me.principal_type = 'human' AND me.principal_id = $2 AND me.role IN ('owner', 'editor')
             JOIN room r ON r.id = m.room_id AND r.archived_at IS NULL
            WHERE p.org_id = $1 AND p.template_key LIKE 'aifactory.%'
            ORDER BY r.name LIMIT 1`,
          [ctx.actor.orgId, person.id]
        );
        roomId = row?.room_id ?? null;
      }
      if (!roomId) {
        delivery.note = "No tenés acceso de edición a ninguna sala con el equipo de AI Factory: pedí que te sumen o que lo arranquen desde allí.";
      } else {
        await requireRoomAccess(ctx.db, actor, roomId, "write");
        const runtime = { db: ctx.db, env: ctx.env, queue: { wake() {} } } as unknown as Runtime;
        const { run } = await startRun(runtime, actor, roomId, DELIVERY_WORKFLOW, {
          idempotencyKey: `prd:${prd.id}:${prd.currentRevisionId}`,
          inputs: {
            titulo: prd.title.replace(/^PRD:\s*/, "").slice(0, 140),
            pedido: content.problem,
            requisitos: (content.requirements ?? []).map((item) => item.text).join("\n"),
            criterios: (content.acceptanceCriteria ?? []).join("\n"),
            cambios: []
          }
        });
        delivery = { workflow: DELIVERY_WORKFLOW, roomId, runId: run.id, note: "Entrega iniciada en AI Factory." };
      }
    }
    const saved = await saveArtifact(ctx, {
      type: "prd", title: prd.title, artifactId: prd.id, note: "Traspaso a desarrollo",
      content: { ...content, status: delivery.runId ? "in_delivery" : "approved", delivery, summaryMarkdown: md(content.summaryMarkdown ?? "", `_${delivery.note}_`) }
    });
    return savedOutput(saved, { handedOff: Boolean(delivery.runId), ...delivery, message: delivery.note }, delivery.note ?? "Traspaso registrado.");
  }
});
