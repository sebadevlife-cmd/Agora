import { z } from "zod";
import { badRequest } from "../../lib/errors.ts";
import { registerTool } from "../../modules/packs/index.ts";
import { addDays, addMonths, bullets, fold, isoDate, md, round, table, today } from "../_shared/content.ts";
import { findArtifact, saveArtifact, savedOutput } from "../_shared/tools.ts";
import { arcoTypes, clauseKinds, reviewedClauseSchema, riskLevels } from "./artifacts.ts";

type ClauseKind = (typeof clauseKinds)[number];
type RiskLevel = (typeof riskLevels)[number];

const partySchema = z.object({ name: z.string().trim().min(1).max(200), role: z.string().max(120).optional(), representative: z.string().max(200).optional() });

// --- Extracción de cláusulas --------------------------------------------------------

/** Páginas del documento: separadas por salto de página (\f) o por marcas «[[página N]]». */
export function splitPages(source: string): Array<{ page: number; text: string }> {
  if (source.includes("\f")) return source.split("\f").map((text, index) => ({ page: index + 1, text }));
  const marker = /\[\[\s*p[áa]gina\s+(\d+)\s*\]\]/gi;
  const matches = [...source.matchAll(marker)];
  if (!matches.length) return [{ page: 1, text: source }];
  const pages: Array<{ page: number; text: string }> = [];
  const head = source.slice(0, matches[0]!.index).trim();
  if (head) pages.push({ page: 1, text: head });
  matches.forEach((match, index) => {
    const start = match.index! + match[0].length;
    const end = index + 1 < matches.length ? matches[index + 1]!.index! : source.length;
    pages.push({ page: Number(match[1]), text: source.slice(start, end) });
  });
  return pages;
}

const ORDINALS = "PRIMERA|SEGUNDA|TERCERA|CUARTA|QUINTA|SEXTA|S[ÉE]PTIMA|OCTAVA|NOVENA|D[ÉE]CIMA(?:\\s*\\S+)?|UND[ÉE]CIMA|DUOD[ÉE]CIMA";
const HEADING = new RegExp(`^\\s*(?:(?:CL[ÁA]USULA|Cl[áa]usula)\\s+[\\wÁÉÍÓÚáéíóú.]+|(?:${ORDINALS})\\b|\\d{1,2}(?:\\.\\d{1,2})?[.)](?=\\s))\\s*[.:\\-–—]?\\s*(.*)$`);

const KIND_RULES: Array<[ClauseKind, RegExp]> = [
  ["proteccion_datos", /(datos personales|proteccion de datos|rgpd|lopd|encargad[oa] del tratamiento)/],
  ["propiedad_intelectual", /(propiedad intelectual|propiedad industrial|derechos de autor|derechos de explotacion)/],
  ["confidencialidad", /confidencial/],
  ["indemnidad", /(indemn|mantener indemne)/],
  ["penalizacion", /(penaliza|clausula penal)/],
  ["responsabilidad", /responsabilidad/],
  ["no_competencia", /(no competencia|pacto de no competir|competir)/],
  ["exclusividad", /exclusiv/],
  ["cesion", /(cesion del contrato|ceder el contrato|subcontrat)/],
  ["ley_jurisdiccion", /(jurisdiccion|ley aplicable|tribunales|fuero|legislacion aplicable)/],
  ["terminacion", /(resolucion|terminacion|rescision|desistimiento|extincion)/],
  ["duracion_renovacion", /(duracion|vigencia|renovac|prorroga)/],
  ["precio_pago", /(precio|pago|honorarios|factura|remuneracion)/],
  ["objeto", /objeto/]
];

export function classifyClause(text: string): ClauseKind {
  const folded = fold(text);
  return KIND_RULES.find(([, pattern]) => pattern.test(folded))?.[0] ?? "otra";
}

export interface ExtractedClause { id: string; kind: ClauseKind; title: string; excerpt: string; page: number }

export function extractClauses(source: string): ExtractedClause[] {
  const clauses: Array<{ title: string; lines: string[]; page: number }> = [];
  for (const { page, text } of splitPages(source)) {
    for (const line of text.split(/\r?\n/)) {
      const heading = HEADING.exec(line);
      if (heading && line.trim().length <= 160) clauses.push({ title: (heading[1] || line).trim() || line.trim(), lines: [line.trim()], page });
      else if (line.trim() && clauses.length) clauses.at(-1)!.lines.push(line.trim());
    }
  }
  const usable = clauses.length
    ? clauses
    : splitPages(source).flatMap(({ page, text }) => text.split(/\n\s*\n/).filter((block) => block.trim().length >= 60)
      .map((block) => ({ title: block.trim().split(/[.:\n]/)[0]!.slice(0, 120), lines: [block.trim()], page })));
  return usable.map((clause, index) => {
    const body = clause.lines.join(" ").replace(/\s+/g, " ").trim();
    return { id: `c${index + 1}`, kind: classifyClause(`${clause.title} ${body}`), title: clause.title.slice(0, 200) || `Cláusula ${index + 1}`, excerpt: body.slice(0, 1200), page: clause.page };
  });
}

registerTool({
  id: "legal.extract_clauses",
  name: "Extraer cláusulas",
  description: "Divide un contrato en cláusulas, las clasifica (responsabilidad, datos, propiedad intelectual...) y guarda la página de cada una para citarla.",
  category: "legal",
  risk: "read",
  input: z.object({
    text: z.string().min(20).max(400_000),
    fileId: z.string().max(100).optional(),
    fileName: z.string().max(200).default("Documento sin nombre")
  }),
  async handler(input) {
    const clauses = extractClauses(input.text);
    if (!clauses.length) throw badRequest("no_clauses", "No pude identificar cláusulas en el documento.");
    const pages = splitPages(input.text).at(-1)!.page;
    const mentionsPersonalData = /datos personales|datos de caracter personal/.test(fold(input.text));
    return {
      data: { clauses, pages, fileId: input.fileId, fileName: input.fileName, mentionsPersonalData },
      summary: `Extraje ${clauses.length} cláusulas de ${input.fileName} (${pages} páginas).`
    };
  }
});

// --- Puntuación de riesgo -----------------------------------------------------------------

interface Assessment { likelihood: number; impact: number; issue?: string; proposed?: string; rationale?: string }

const SPANISH_FORUM = /(espana|espanol|madrid|barcelona|valencia|sevilla|bilbao|zaragoza|malaga)/;

export function assessClause(kind: ClauseKind, excerpt: string): Assessment {
  const text = fold(excerpt);
  switch (kind) {
    case "responsabilidad":
      if (/ilimitad|sin limite/.test(text)) return { likelihood: 3, impact: 3, issue: "Responsabilidad ilimitada.", proposed: "La responsabilidad total de cada parte se limita al importe efectivamente pagado en los doce meses anteriores al hecho, salvo dolo o culpa grave.", rationale: "Tope de mercado; acota la exposición sin eximir conductas graves." };
      if (/limitad|tope|no podra exceder|maxim/.test(text)) return { likelihood: 1, impact: 2 };
      return { likelihood: 2, impact: 2, issue: "No fija un tope de responsabilidad.", proposed: "Agregar un tope de responsabilidad equivalente a lo pagado en los doce meses anteriores.", rationale: "Sin tope, la exposición queda abierta." };
    case "indemnidad":
      if (/cualquier|toda|todo tipo/.test(text)) return { likelihood: 2, impact: 3, issue: "Indemnidad amplia, sin límite de supuestos.", proposed: "La obligación de mantener indemne se limita a reclamaciones de terceros derivadas de un incumplimiento acreditado de la parte obligada.", rationale: "Acota la indemnidad a lo que la parte controla." };
      return { likelihood: 1, impact: 2 };
    case "penalizacion": {
      const pcts = [...text.matchAll(/(\d{1,3})\s*(?:%|por ciento)/g)].map((match) => Number(match[1]));
      if (pcts.some((value) => value > 10)) return { likelihood: 2, impact: 3, issue: `Penalización alta (${Math.max(...pcts)} %).`, proposed: "La penalización no podrá superar el 10 % del importe del pedido afectado y será la única compensación por ese incumplimiento.", rationale: "Proporcionalidad (art. 1154 CC) y evita acumulación con daños." };
      return { likelihood: 2, impact: 2 };
    }
    case "duracion_renovacion":
      if (/automatic|tacita/.test(text)) return { likelihood: 2, impact: 2, issue: "Renovación automática.", proposed: "Cualquiera de las partes podrá oponerse a la prórroga con un preaviso de treinta días, sin penalización.", rationale: "Evita quedar atado a renovaciones no deseadas." };
      return { likelihood: 1, impact: 1 };
    case "terminacion":
      if (/sin causa|unilateral|en cualquier momento/.test(text) && !/ambas partes|cualquiera de las partes/.test(text)) return { likelihood: 2, impact: 2, issue: "Terminación unilateral sólo a favor de la otra parte.", proposed: "Cualquiera de las partes podrá resolver el contrato con un preaviso de treinta días.", rationale: "Reciprocidad." };
      return { likelihood: 1, impact: 2 };
    case "proteccion_datos":
      if (/encargad|articulo 28|art\. 28/.test(text)) return { likelihood: 1, impact: 2 };
      return { likelihood: 2, impact: 3, issue: "Tratamiento de datos sin contrato de encargo (art. 28 RGPD).", proposed: "Las partes firman como anexo un acuerdo de encargo del tratamiento conforme al art. 28 RGPD.", rationale: "Obligación legal; sin él la parte responsable queda expuesta a sanción." };
    case "propiedad_intelectual":
      if (/(cede|cesion|transfier)/.test(text) && /(exclusiva|todos los derechos|en exclusiva)/.test(text)) return { likelihood: 2, impact: 3, issue: "Cesión exclusiva y total de propiedad intelectual.", proposed: "Se concede una licencia no exclusiva para los usos del objeto del contrato; el know-how y las herramientas previas siguen siendo del estudio.", rationale: "Protege el activo reutilizable del estudio." };
      return { likelihood: 1, impact: 2 };
    case "no_competencia":
      return /\d+\s*(anos|meses)/.test(text)
        ? { likelihood: 2, impact: 3, issue: "Pacto de no competencia con plazo.", proposed: "Se elimina el pacto de no competencia o se limita a seis meses, a clientes concretos y con compensación.", rationale: "Restricción desproporcionada de la actividad." }
        : { likelihood: 2, impact: 2, issue: "Pacto de no competencia.", proposed: "Limitar el pacto en tiempo, territorio y clientes.", rationale: "Proporcionalidad." };
    case "exclusividad":
      return { likelihood: 2, impact: 2, issue: "Exclusividad.", proposed: "La exclusividad se limita al objeto concreto del contrato y a su vigencia.", rationale: "Evita bloquear otras oportunidades." };
    case "cesion":
      if (/sin (necesidad de )?(su )?consentimiento/.test(text)) return { likelihood: 2, impact: 2, issue: "La otra parte puede ceder el contrato sin consentimiento.", proposed: "Ninguna parte podrá ceder el contrato sin el consentimiento previo y por escrito de la otra.", rationale: "Control sobre con quién se contrata." };
      return { likelihood: 1, impact: 1 };
    case "ley_jurisdiccion":
      if (!SPANISH_FORUM.test(text)) return { likelihood: 2, impact: 2, issue: "Ley o fuero extranjero.", proposed: "El contrato se rige por la ley española; las partes se someten a los juzgados y tribunales de Madrid.", rationale: "Evita litigar fuera y con otra ley." };
      return { likelihood: 1, impact: 1 };
    case "precio_pago": {
      const days = [...text.matchAll(/(\d{1,3})\s*dias/g)].map((match) => Number(match[1]));
      if (days.some((value) => value > 60)) return { likelihood: 2, impact: 2, issue: `Plazo de pago de ${Math.max(...days)} días.`, proposed: "Las facturas se pagan a treinta días desde su recepción; nunca más de sesenta.", rationale: "Ley 3/2004 de morosidad: máximo sesenta días entre empresas." };
      return { likelihood: 1, impact: 1 };
    }
    default:
      return { likelihood: 1, impact: 1 };
  }
}

export const riskOf = (score: number): RiskLevel => (score >= 6 ? "alto" : score >= 3 ? "medio" : "bajo");

const REQUIRED_KINDS: Array<[ClauseKind, string]> = [
  ["responsabilidad", "No hay cláusula de responsabilidad: la exposición queda sin tope."],
  ["confidencialidad", "No hay cláusula de confidencialidad."],
  ["terminacion", "No regula cómo se termina el contrato."],
  ["ley_jurisdiccion", "No fija ley aplicable ni jurisdicción."]
];

const extractedClause = z.object({
  id: z.string(), kind: z.enum(clauseKinds), title: z.string(), excerpt: z.string(), page: z.number().int().min(1).optional()
});

export function scoreClauses(clauses: Array<z.infer<typeof extractedClause>>, mentionsPersonalData: boolean) {
  const scored = clauses.map((clause) => {
    const assessment = assessClause(clause.kind, clause.excerpt);
    const score = assessment.likelihood * assessment.impact;
    return { ...clause, likelihood: assessment.likelihood, impact: assessment.impact, score, risk: riskOf(score), assessment };
  });
  const kinds = new Set(scored.map((clause) => clause.kind));
  const missing = REQUIRED_KINDS.filter(([kind]) => !kinds.has(kind)).map(([kind, issue]) => ({ kind, issue }));
  if (mentionsPersonalData && !kinds.has("proteccion_datos")) missing.push({ kind: "proteccion_datos", issue: "Hay datos personales y no hay cláusula de protección de datos ni encargo del tratamiento." });
  const high = scored.filter((clause) => clause.risk === "alto").length;
  const medium = scored.filter((clause) => clause.risk === "medio").length;
  const overallRisk: RiskLevel = high ? "alto" : medium || missing.length ? "medio" : "bajo";
  const riskScore = round(Math.min(100, (scored.reduce((sum, clause) => sum + clause.score, 0) + missing.length * 6) / Math.max(1, scored.length + missing.length) / 9 * 100), 0);
  const recommendation = high >= 3 ? "no_firmar" as const : high || medium || missing.length ? "negociar" as const : "firmar" as const;
  return { scored, missing, overallRisk, riskScore, recommendation, high, medium };
}

registerTool({
  id: "legal.score_risk",
  name: "Puntuar riesgo de cláusulas",
  description: "Puntúa cada cláusula con probabilidad × impacto (1–9) según el playbook del estudio y detecta cláusulas que faltan.",
  category: "legal",
  risk: "read",
  input: z.object({ clauses: z.array(extractedClause).min(1).max(300), mentionsPersonalData: z.boolean().default(false) }),
  async handler(input) {
    const result = scoreClauses(input.clauses, input.mentionsPersonalData);
    return {
      data: {
        clauses: result.scored.map(({ assessment, ...clause }) => ({ ...clause, issue: assessment.issue, proposed: assessment.proposed, rationale: assessment.rationale })),
        missing: result.missing, overallRisk: result.overallRisk, riskScore: result.riskScore, recommendation: result.recommendation,
        highCount: result.high, mediumCount: result.medium
      },
      summary: `Riesgo ${result.overallRisk}: ${result.high} cláusulas de riesgo alto, ${result.medium} de riesgo medio, ${result.missing.length} faltantes.`
    };
  }
});

// --- Informe con redlines ---------------------------------------------------------------------

const scoredClause = extractedClause.extend({
  likelihood: z.number().int().min(1).max(3), impact: z.number().int().min(1).max(3), score: z.number().int().min(1).max(9),
  risk: z.enum(riskLevels), issue: z.string().optional(), proposed: z.string().optional(), rationale: z.string().optional()
});

const RECOMMENDATION_LABEL = { firmar: "Firmar", negociar: "Negociar antes de firmar", no_firmar: "No firmar en estos términos" } as const;

registerTool({
  id: "legal.draft_review",
  name: "Informe legal con redlines",
  description: "Guarda el informe de revisión del contrato: cláusulas con riesgo, redlines propuestos y cita a la página del documento en Drive.",
  category: "legal",
  risk: "write",
  input: z.object({
    contractType: z.string().trim().min(1).max(120).default("Contrato"),
    counterparty: z.string().max(200).optional(),
    parties: z.array(partySchema).max(20).default([]),
    fileId: z.string().max(100).optional(),
    fileName: z.string().max(200).default("Documento sin nombre"),
    pages: z.number().int().min(1).optional(),
    clauses: z.array(scoredClause).min(1).max(300),
    missing: z.array(z.object({ kind: z.enum(clauseKinds), issue: z.string().max(600) })).max(30).default([]),
    overallRisk: z.enum(riskLevels),
    riskScore: z.number().min(0).max(100),
    recommendation: z.enum(["firmar", "negociar", "no_firmar"])
  }),
  async handler(input, ctx) {
    const clauses = input.clauses.map((clause) => reviewedClauseSchema.parse({
      id: clause.id, kind: clause.kind, title: clause.title, excerpt: clause.excerpt, page: clause.page,
      likelihood: clause.likelihood, impact: clause.impact, score: clause.score, risk: clause.risk, issue: clause.issue,
      redline: clause.proposed && clause.risk !== "bajo" ? { original: clause.excerpt.slice(0, 1200), proposed: clause.proposed, rationale: clause.rationale ?? "" } : undefined,
      citation: { fileId: input.fileId, fileName: input.fileName, page: clause.page, quote: clause.excerpt.slice(0, 240) }
    }));
    const flagged = clauses.filter((clause) => clause.risk !== "bajo");
    const cite = (clause: (typeof clauses)[number]) => `${input.fileName}${clause.page ? `, pág. ${clause.page}` : ""}`;
    const summaryMarkdown = md(
      `## Revisión: ${input.contractType}${input.counterparty ? ` con ${input.counterparty}` : ""}`,
      `**Riesgo ${input.overallRisk}** (${input.riskScore}/100) · Recomendación: **${RECOMMENDATION_LABEL[input.recommendation]}**`,
      table(["Cláusula", "Tipo", "Riesgo", "P×I", "Fuente"], clauses.map((clause) => [clause.title, clause.kind, clause.risk, `${clause.likelihood}×${clause.impact}`, cite(clause)])),
      flagged.length ? `### Redlines propuestos\n${flagged.filter((clause) => clause.redline).map((clause) =>
        `**${clause.title}** (${cite(clause)}): ${clause.issue ?? ""}\n> ${clause.redline!.proposed}\n\n_${clause.redline!.rationale}_`).join("\n\n")}` : null,
      input.missing.length ? `### Faltan\n${bullets(input.missing.map((item) => item.issue))}` : null,
      "_Borrador para revisión de un/a abogado/a: no constituye asesoramiento hasta su aprobación._"
    );
    const saved = await saveArtifact(ctx, {
      type: "legal_review", title: `Revisión ${input.fileName}`.slice(0, 140), note: "Revisión con redlines",
      content: {
        document: { fileId: input.fileId, fileName: input.fileName, pages: input.pages }, contractType: input.contractType,
        counterparty: input.counterparty, parties: input.parties, clauses, missingClauses: input.missing, overallRisk: input.overallRisk,
        riskScore: input.riskScore, recommendation: input.recommendation, status: "in_review", summaryMarkdown
      }
    });
    return savedOutput(saved, { flagged: flagged.length, redlines: flagged.filter((clause) => clause.redline).length, markdown: summaryMarkdown },
      `Informe con ${flagged.filter((clause) => clause.redline).length} redlines.`);
  }
});

registerTool({
  id: "legal.finalize_review",
  name: "Cerrar revisión legal",
  description: "Deja constancia de la decisión del abogado o abogada sobre el informe (aprobado o con cambios pedidos).",
  category: "legal",
  risk: "write",
  input: z.object({ artifactId: z.string().uuid(), decision: z.enum(["approved", "changes_requested"]), note: z.string().max(2000).optional() }),
  async handler(input, ctx) {
    const review = await findArtifact(ctx, "legal_review", input.artifactId);
    if (!review?.currentRevision) throw badRequest("no_legal_review", "No encontramos el informe legal.");
    const content = review.currentRevision.content as Record<string, unknown>;
    const label = input.decision === "approved" ? "Aprobado por el equipo legal" : "Cambios pedidos por el equipo legal";
    const saved = await saveArtifact(ctx, {
      type: "legal_review", title: review.title, artifactId: review.id, note: label,
      content: { ...content, status: input.decision, decidedAt: new Date().toISOString(), summaryMarkdown: md(String(content.summaryMarkdown ?? ""), `**${label}.**${input.note ? ` ${input.note}` : ""}`) }
    });
    return savedOutput(saved, { status: input.decision }, `${label}.`);
  }
});

// --- Expediente ----------------------------------------------------------------------------

registerTool({
  id: "legal.update_case_file",
  name: "Actualizar expediente",
  description: "Ordena la cronología del expediente con citas a los documentos, calcula los plazos (críticos a menos de N días) y guarda la versión.",
  category: "legal",
  risk: "write",
  input: z.object({
    artifactId: z.string().uuid().optional(),
    matter: z.string().trim().min(1).max(300),
    caseNumber: z.string().max(80).optional(),
    jurisdiction: z.string().max(160).optional(),
    counterparty: z.string().max(200).optional(),
    parties: z.array(partySchema).max(30).default([]),
    events: z.array(z.object({ date: isoDate, event: z.string().trim().min(1).max(600), fileName: z.string().max(200).optional(), fileId: z.string().max(100).optional(), page: z.number().int().min(1).optional() })).max(500).default([]),
    deadlines: z.array(z.object({ date: isoDate, description: z.string().trim().min(1).max(400) })).max(100).default([]),
    criticalDays: z.number().int().min(1).max(90).default(10),
    asOf: isoDate.optional()
  }),
  async handler(input, ctx) {
    const existing = input.artifactId ? await findArtifact(ctx, "case_file", input.artifactId) : null;
    const previous = (existing?.currentRevision?.content ?? {}) as { timeline?: Array<{ date: string; event: string; citation?: unknown }>; deadlines?: Array<{ date: string; description: string }>; documents?: Array<{ fileName: string; fileId?: string }> };
    const asOf = input.asOf ?? today();
    const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to.slice(0, 10)}T00:00:00Z`) - Date.parse(`${from.slice(0, 10)}T00:00:00Z`)) / 86_400_000);
    const timeline = [
      ...(previous.timeline ?? []),
      ...input.events.map((item) => ({ date: item.date, event: item.event, citation: item.fileName ? { fileId: item.fileId, fileName: item.fileName, page: item.page } : undefined }))
    ].sort((a, b) => a.date.localeCompare(b.date));
    const deadlines = [...(previous.deadlines ?? []), ...input.deadlines]
      .filter((item, index, list) => list.findIndex((other) => other.date === item.date && other.description === item.description) === index)
      .map((item) => {
        const daysLeft = daysBetween(asOf, item.date);
        return { date: item.date, description: item.description, daysLeft, critical: daysLeft >= 0 && daysLeft <= input.criticalDays };
      })
      .sort((a, b) => a.date.localeCompare(b.date));
    const documents = [...(previous.documents ?? []), ...input.events.filter((item) => item.fileName).map((item) => ({ fileName: item.fileName!, fileId: item.fileId }))]
      .filter((doc, index, list) => list.findIndex((other) => other.fileName === doc.fileName) === index);
    const critical = deadlines.filter((item) => item.critical);
    const overdue = deadlines.filter((item) => item.daysLeft < 0);
    const summaryMarkdown = md(
      `## Expediente: ${input.matter}${input.caseNumber ? ` (${input.caseNumber})` : ""}`,
      critical.length ? `### Plazos críticos (≤ ${input.criticalDays} días)\n${bullets(critical.map((item) => `${item.date}: ${item.description} (${item.daysLeft} días)`))}` : "Sin plazos críticos.",
      overdue.length ? `### Vencidos\n${bullets(overdue.map((item) => `${item.date}: ${item.description}`))}` : null,
      timeline.length ? `### Cronología\n${table(["Fecha", "Hecho", "Fuente"], timeline.map((item) => {
        const citation = item.citation as { fileName?: string; page?: number } | undefined;
        return [item.date, item.event, citation?.fileName ? `${citation.fileName}${citation.page ? `, pág. ${citation.page}` : ""}` : "—"];
      }))}` : null
    );
    const saved = await saveArtifact(ctx, {
      type: "case_file", title: `Expediente ${input.matter}`, artifactId: existing?.id ?? null, note: "Actualización del expediente",
      content: {
        ...(existing?.currentRevision?.content ?? {}),
        matter: input.matter, caseNumber: input.caseNumber, jurisdiction: input.jurisdiction, counterparty: input.counterparty,
        status: "en_curso", parties: input.parties, timeline, deadlines, documents, summaryMarkdown
      }
    });
    return savedOutput(saved, { criticalCount: critical.length, overdueCount: overdue.length, events: timeline.length, markdown: summaryMarkdown },
      `Expediente con ${timeline.length} hechos y ${critical.length} plazos críticos.`);
  }
});

// --- RGPD: derechos de las personas (ARCO+) -------------------------------------------------------

const ARCO_STEPS: Record<(typeof arcoTypes)[number], string[]> = {
  acceso: ["Localizar los datos en todos los sistemas (CRM, correo, Drive, facturación).", "Preparar copia con fines, destinatarios, plazo de conservación y origen (art. 15)."],
  rectificacion: ["Verificar el dato correcto con soporte documental.", "Rectificar en todos los sistemas y avisar a destinatarios (art. 16 y 19)."],
  supresion: ["Comprobar si hay obligación legal de conservar (facturación, laboral).", "Suprimir o bloquear y avisar a destinatarios (art. 17 y 19)."],
  oposicion: ["Cesar el tratamiento basado en interés legítimo o mercadotecnia (art. 21).", "Agregar a la lista de supresión comercial."],
  limitacion: ["Marcar los datos como limitados mientras se resuelve (art. 18)."],
  portabilidad: ["Exportar en formato estructurado y de uso común (CSV/JSON) (art. 20)."]
};

registerTool({
  id: "rgpd.register_request",
  name: "Registrar solicitud de derechos",
  description: "Registra una solicitud de derechos RGPD (acceso, rectificación, supresión, oposición, limitación, portabilidad) con su plazo legal de un mes (prorrogable dos) y la lista de pasos.",
  category: "legal",
  risk: "write",
  input: z.object({
    type: z.enum(arcoTypes),
    requesterName: z.string().trim().min(1).max(200),
    receivedAt: isoDate,
    channel: z.string().max(80).default("correo"),
    identityVerified: z.boolean().default(false),
    extensionMonths: z.number().int().min(0).max(2).default(0),
    asOf: isoDate.optional()
  }),
  async handler(input, ctx) {
    const deadline = addMonths(input.receivedAt, 1 + input.extensionMonths);
    const asOf = input.asOf ?? today();
    const daysLeft = Math.round((Date.parse(`${deadline}T00:00:00Z`) - Date.parse(`${asOf}T00:00:00Z`)) / 86_400_000);
    const items = [
      { id: "identidad", requirement: "Verificar la identidad de quien solicita (sin pedir más datos de los necesarios).", reference: "Art. 12.6 RGPD", status: input.identityVerified ? "cumple" as const : "pendiente" as const },
      ...ARCO_STEPS[input.type].map((requirement, index) => ({ id: `paso-${index + 1}`, requirement, reference: "RGPD", status: "pendiente" as const, due: deadline })),
      { id: "respuesta", requirement: `Responder por escrito antes del ${deadline}${input.extensionMonths ? " (prórroga comunicada dentro del primer mes)" : ""}.`, reference: "Art. 12.3 RGPD", status: "pendiente" as const, due: deadline },
      { id: "registro", requirement: "Dejar constancia de la solicitud y la respuesta (responsabilidad proactiva).", reference: "Art. 5.2 RGPD", status: "pendiente" as const }
    ];
    const summaryMarkdown = md(
      `## Solicitud de ${input.type} — recibida el ${input.receivedAt}`,
      `Plazo de respuesta: **${deadline}** (${daysLeft >= 0 ? `quedan ${daysLeft} días` : `vencida hace ${-daysLeft} días`}). Identidad ${input.identityVerified ? "verificada" : "**pendiente de verificar**"}.`,
      bullets(items.map((item) => `${item.requirement} (${item.reference})`))
    );
    const saved = await saveArtifact(ctx, {
      type: "compliance_checklist", title: `Derecho de ${input.type} ${input.receivedAt}`, note: "Solicitud registrada",
      content: {
        framework: "RGPD", scope: `Solicitud de ${input.type}`, items,
        request: { type: input.type, requesterName: input.requesterName, channel: input.channel, receivedAt: input.receivedAt, deadline, extensionMonths: input.extensionMonths, identityVerified: input.identityVerified, status: "abierta" },
        summaryMarkdown
      }
    });
    return savedOutput(saved, { deadline, daysLeft, overdue: daysLeft < 0, identityVerified: input.identityVerified, markdown: summaryMarkdown },
      `Solicitud de ${input.type}: vence el ${deadline}.`);
  }
});

registerTool({
  id: "rgpd.close_request",
  name: "Cerrar solicitud de derechos",
  description: "Cierra la solicitud de derechos con su resultado y deja constancia de si se respondió en plazo.",
  category: "legal",
  risk: "write",
  input: z.object({ artifactId: z.string().uuid(), outcome: z.enum(["atendida", "parcial", "denegada"]).default("atendida"), closedAt: isoDate.optional(), note: z.string().max(2000).optional() }),
  async handler(input, ctx) {
    const checklist = await findArtifact(ctx, "compliance_checklist", input.artifactId);
    const content = checklist?.currentRevision?.content as { request?: { deadline: string; [key: string]: unknown }; items?: Array<Record<string, unknown>>; summaryMarkdown?: string } | undefined;
    if (!checklist || !content?.request) throw badRequest("no_rgpd_request", "No encontramos la solicitud de derechos.");
    const closedAt = input.closedAt ?? today();
    const onTime = closedAt <= content.request.deadline;
    const saved = await saveArtifact(ctx, {
      type: "compliance_checklist", title: checklist.title, artifactId: checklist.id, note: "Solicitud cerrada",
      content: {
        ...content,
        items: (content.items ?? []).map((item) => ({ ...item, status: item.status === "pendiente" ? "cumple" : item.status })),
        request: { ...content.request, status: "cerrada", outcome: input.outcome, closedAt, onTime },
        summaryMarkdown: md(content.summaryMarkdown ?? "", `**Cerrada el ${closedAt}: ${input.outcome}${onTime ? ", en plazo" : ", fuera de plazo"}.**${input.note ? ` ${input.note}` : ""}`)
      }
    });
    return savedOutput(saved, { onTime, outcome: input.outcome }, `Solicitud cerrada ${onTime ? "en plazo" : "fuera de plazo"}.`);
  }
});

// --- Fiscal & compliance ---------------------------------------------------------------------

const FISCAL_ITEMS = [
  { id: "303", requirement: "Modelo 303 — IVA trimestral.", reference: "AEAT", dayOfQuarterEnd: 20 },
  { id: "111", requirement: "Modelo 111 — retenciones de trabajo y profesionales.", reference: "AEAT", dayOfQuarterEnd: 20 },
  { id: "115", requirement: "Modelo 115 — retenciones de alquileres.", reference: "AEAT", dayOfQuarterEnd: 20 },
  { id: "349", requirement: "Modelo 349 — operaciones intracomunitarias (si las hay).", reference: "AEAT", dayOfQuarterEnd: 20 }
];

const RGPD_ITEMS = [
  { id: "rat", requirement: "Registro de actividades de tratamiento al día.", reference: "Art. 30 RGPD" },
  { id: "info", requirement: "Cláusulas informativas en formularios y contratos.", reference: "Art. 13 y 14 RGPD" },
  { id: "encargos", requirement: "Contratos de encargo con todos los proveedores que tratan datos.", reference: "Art. 28 RGPD" },
  { id: "brechas", requirement: "Procedimiento de notificación de brechas en 72 horas.", reference: "Art. 33 RGPD" },
  { id: "eipd", requirement: "Evaluaciones de impacto de los tratamientos de alto riesgo.", reference: "Art. 35 RGPD" },
  { id: "transferencias", requirement: "Transferencias internacionales con garantías (cláusulas tipo, adecuación).", reference: "Cap. V RGPD" },
  { id: "dpd", requirement: "Delegado de protección de datos designado si corresponde.", reference: "Art. 37 RGPD; art. 34 LOPDGDD" }
];

registerTool({
  id: "compliance.build_checklist",
  name: "Checklist de cumplimiento",
  description: "Arma el checklist de cumplimiento del período: obligaciones fiscales trimestrales o controles RGPD/LOPDGDD, con referencia normativa y responsable.",
  category: "legal",
  risk: "write",
  input: z.object({ framework: z.enum(["RGPD", "fiscal"]), scope: z.string().trim().min(1).max(300), quarterEnd: isoDate.optional(), owner: z.string().max(120).optional() }),
  async handler(input, ctx) {
    const items = input.framework === "fiscal"
      ? FISCAL_ITEMS.map(({ dayOfQuarterEnd, ...item }) => ({ ...item, status: "pendiente" as const, owner: input.owner, due: input.quarterEnd ? addDays(input.quarterEnd, dayOfQuarterEnd) : undefined }))
      : RGPD_ITEMS.map((item) => ({ ...item, status: "pendiente" as const, owner: input.owner, due: undefined }));
    const summaryMarkdown = md(`## Checklist ${input.framework}: ${input.scope}`, table(["Requisito", "Referencia", "Vence"], items.map((item) => [item.requirement, item.reference, item.due ?? "—"])));
    const saved = await saveArtifact(ctx, {
      type: "compliance_checklist", title: `Checklist ${input.framework} ${input.scope}`, note: "Checklist de cumplimiento",
      content: { framework: input.framework, scope: input.scope, items, score: 0, summaryMarkdown }
    });
    return savedOutput(saved, { items: items.length, markdown: summaryMarkdown }, `Checklist ${input.framework} con ${items.length} puntos.`);
  }
});

registerTool({
  id: "privacy.draft_dpia",
  name: "Borrador de EIPD",
  description: "Arma el borrador de evaluación de impacto (EIPD/DPIA): descripción, necesidad, riesgos con probabilidad × gravedad, medidas y riesgo residual.",
  category: "legal",
  risk: "write",
  input: z.object({
    processing: z.string().trim().min(1).max(300),
    purpose: z.string().trim().min(1).max(600),
    legalBasis: z.string().trim().min(1).max(200),
    dataCategories: z.array(z.string().trim().min(1).max(120)).min(1).max(40),
    dataSubjects: z.array(z.string().trim().min(1).max(120)).min(1).max(20),
    recipients: z.array(z.string().max(200)).max(30).default([]),
    internationalTransfers: z.string().max(600).optional(),
    risks: z.array(z.object({ risk: z.string().trim().min(1).max(400), likelihood: z.number().int().min(1).max(3), severity: z.number().int().min(1).max(3), measures: z.array(z.string().max(400)).max(20).default([]) })).min(1).max(50)
  }),
  async handler(input, ctx) {
    const risks = input.risks.map((item) => {
      const reduced = Math.max(1, item.likelihood * item.severity - item.measures.length * 2);
      return { ...item, level: riskOf(item.likelihood * item.severity), residual: riskOf(reduced) };
    });
    const residualRisk = risks.some((item) => item.residual === "alto") ? "alto" as const : risks.some((item) => item.residual === "medio") ? "medio" as const : "bajo" as const;
    const special = input.dataCategories.some((category) => /(salud|biometr|ideolog|religi|sindical|sexual|origen etnico|penal)/.test(fold(category)));
    const summaryMarkdown = md(
      `## EIPD: ${input.processing}`,
      `Finalidad: ${input.purpose} · Base jurídica: ${input.legalBasis}${special ? " · **Incluye categorías especiales (art. 9 RGPD)**" : ""}`,
      table(["Riesgo", "P×G", "Nivel", "Medidas", "Residual"], risks.map((item) => [item.risk, `${item.likelihood}×${item.severity}`, item.level, item.measures.join("; ") || "—", item.residual])),
      residualRisk === "alto" ? "**Riesgo residual alto: corresponde consulta previa a la AEPD (art. 36 RGPD).**" : `Riesgo residual ${residualRisk}.`
    );
    const saved = await saveArtifact(ctx, {
      type: "dpia", title: `EIPD ${input.processing}`, note: "Borrador de EIPD",
      content: {
        processing: input.processing, purpose: input.purpose, legalBasis: input.legalBasis, dataCategories: input.dataCategories, dataSubjects: input.dataSubjects,
        recipients: input.recipients, internationalTransfers: input.internationalTransfers,
        risks: risks.map(({ residual: _residual, ...item }) => item), residualRisk, requiresPriorConsultation: residualRisk === "alto", status: "draft", summaryMarkdown
      }
    });
    return savedOutput(saved, { residualRisk, requiresPriorConsultation: residualRisk === "alto", markdown: summaryMarkdown }, `EIPD con riesgo residual ${residualRisk}.`);
  }
});
