import { z } from "zod";
import { badRequest } from "../../lib/errors.ts";
import { findPeople, personKey } from "../../lib/people.ts";
import { registerTool } from "../../modules/packs/index.ts";
import { addDays, bullets, currency, fold, isoDate, md, round, table } from "../_shared/content.ts";
import { findArtifact, registerConnectorTool, saveArtifact, savedOutput } from "../_shared/tools.ts";
import { decisionValues } from "./artifacts.ts";

// --- ATS simulado -----------------------------------------------------------------------------

export const MOCK_CANDIDATES = [
  { name: "Lucía Paredes", age: 29, gender: "mujer", scores: { craft: 5, collaboration: 4, communication: 4, ownership: 4 }, evidence: ["Portfolio con tres sistemas de diseño en producción.", "Lideró la migración de componentes en su equipo actual."], notes: "Muy sólida en el ejercicio práctico." },
  { name: "Martín Gil", age: 41, gender: "hombre", scores: { craft: 4, collaboration: 3, communication: 3, ownership: 4 }, evidence: ["Diez años en agencia; casos de rebranding.", "Ejercicio práctico correcto, poco detalle en accesibilidad."], notes: "Quizás demasiado mayor para el equipo." },
  { name: "Aisha Benali", age: 33, gender: "mujer", nationality: "marroquí", scores: { craft: 4, collaboration: 5, communication: 4, ownership: 3 }, evidence: ["Facilitó talleres de co-diseño con clientes.", "Buen criterio de priorización en el ejercicio."], notes: "" },
  { name: "Pedro Sanz", age: 25, gender: "hombre", scores: { craft: 3, collaboration: 3, communication: 2, ownership: 2 }, evidence: ["Primer empleo; portfolio académico."], notes: "Buen encaje cultural." }
];

registerConnectorTool({
  id: "ats.list_candidates",
  name: "Candidaturas del ATS",
  description: "Trae las candidaturas de una búsqueda con las notas de entrevista del ATS.",
  category: "talento",
  connector: "ATS",
  risk: "read",
  input: z.object({ role: z.string().trim().min(1).max(140), stage: z.string().max(40).default("entrevista_final") }),
  async mock(input) {
    return { data: { role: input.role, candidates: MOCK_CANDIDATES }, summary: `Traje ${MOCK_CANDIDATES.length} candidaturas para ${input.role}.` };
  }
});

// --- Descripción de puesto ----------------------------------------------------------------------

const EXCLUSIONARY: Array<[RegExp, string]> = [
  [/\bjoven(es)?\b/, "«joven»: discrimina por edad; describí la experiencia que buscás."],
  [/(menor de|hasta) \d+ anos/, "Límite de edad: no es un requisito legítimo."],
  [/\bnativ[oa]\b/, "«nativo/a»: pedí el nivel de idioma (p. ej. C2) en lugar del origen."],
  [/buena presencia/, "«buena presencia»: criterio no relacionado con el puesto."],
  [/\b(rockstar|ninja|guru|crack)\b/, "Jerga que aleja candidaturas diversas; usá el nombre del rol."],
  [/recien (egresad|licenciad)/, "«recién egresado/a»: discrimina por edad."],
  [/disponibilidad total|sin cargas familiares/, "Exigencia que discrimina a personas con cuidados a cargo."],
  [/\b(el candidato|los candidatos)\b/, "Lenguaje en masculino genérico: preferí «la persona candidata»."]
];

export function inclusiveCheck(text: string, mustHave: number, hasSalary: boolean) {
  const folded = fold(text);
  const flags = EXCLUSIONARY.filter(([pattern]) => pattern.test(folded)).map(([, message]) => message);
  if (mustHave > 6) flags.push(`Hay ${mustHave} requisitos obligatorios: más de seis reduce las candidaturas (sobre todo de mujeres). Pasá algunos a deseables.`);
  if (!hasSalary) flags.push("Sin banda salarial: publicarla mejora la equidad y la tasa de respuesta.");
  return { score: Math.max(0, 100 - flags.length * 15), flags };
}

const list = z.array(z.string().trim().min(1).max(400));

registerTool({
  id: "hiring.draft_job_description",
  name: "Descripción de puesto",
  description: "Arma la descripción de puesto (misión, responsabilidades, requisitos obligatorios y deseables, banda salarial) y revisa el lenguaje inclusivo.",
  category: "talento",
  risk: "write",
  input: z.object({
    role: z.string().trim().min(1).max(140),
    team: z.string().trim().min(1).max(120),
    level: z.string().max(60).optional(),
    location: z.string().max(120).optional(),
    modality: z.enum(["presencial", "hibrido", "remoto"]).default("hibrido"),
    mission: z.string().trim().min(1).max(1000),
    responsibilities: list.min(1).max(20),
    mustHave: list.min(1).max(12),
    niceToHave: list.max(12).default([]),
    salaryMin: z.number().min(0).optional(),
    salaryMax: z.number().min(0).optional(),
    currency: currency.default("EUR")
  }),
  async handler(input, ctx) {
    const hasSalary = input.salaryMin !== undefined && input.salaryMax !== undefined;
    if (hasSalary && input.salaryMin! > input.salaryMax!) throw badRequest("invalid_salary", "El mínimo de la banda no puede superar el máximo.");
    const check = inclusiveCheck([input.mission, ...input.responsibilities, ...input.mustHave, ...input.niceToHave].join("\n"), input.mustHave.length, hasSalary);
    const summaryMarkdown = md(
      `## ${input.role} — ${input.team}`,
      input.mission,
      `### Qué vas a hacer\n${bullets(input.responsibilities)}`,
      `### Qué necesitamos\n${bullets(input.mustHave)}`,
      input.niceToHave.length ? `### Suma\n${bullets(input.niceToHave)}` : null,
      hasSalary ? `**Banda salarial:** ${input.salaryMin}–${input.salaryMax} ${input.currency} brutos anuales · ${input.modality}` : `Modalidad: ${input.modality}`,
      check.flags.length ? `### Revisión de lenguaje inclusivo (${check.score}/100)\n${bullets(check.flags)}` : `Lenguaje inclusivo: ${check.score}/100.`
    );
    const saved = await saveArtifact(ctx, {
      type: "job_description", title: `Puesto: ${input.role}`, note: "Borrador de descripción",
      content: {
        role: input.role, team: input.team, level: input.level, location: input.location, modality: input.modality, mission: input.mission,
        responsibilities: input.responsibilities, mustHave: input.mustHave, niceToHave: input.niceToHave,
        salaryRange: hasSalary ? { min: input.salaryMin, max: input.salaryMax, currency: input.currency } : undefined,
        inclusiveLanguage: check, status: "draft", summaryMarkdown
      }
    });
    return savedOutput(saved, { inclusiveScore: check.score, flags: check.flags, markdown: summaryMarkdown }, `Descripción de ${input.role} (lenguaje inclusivo ${check.score}/100).`);
  }
});

// --- Evaluación ciega -------------------------------------------------------------------------------

export const DEFAULT_CRITERIA = [
  { key: "craft", label: "Oficio (ejercicio práctico y portfolio)", weight: 40 },
  { key: "collaboration", label: "Colaboración", weight: 20 },
  { key: "communication", label: "Comunicación", weight: 20 },
  { key: "ownership", label: "Autonomía y responsabilidad", weight: 20 }
];

const PROTECTED = ["age", "gender", "nationality", "photoUrl", "maritalStatus", "religion", "disability", "birthDate", "pregnancy"] as const;
const BIASED_NOTES: Array<[RegExp, string]> = [
  [/(mayor|joven|edad)/, "edad"],
  [/(embaraz|hijos|familia|maternidad|paternidad)/, "situación familiar"],
  [/(acento|origen|extranjer|nacionalidad)/, "origen"],
  [/(encaje cultural|culture fit|encaja con nosotros)/, "«encaje cultural» sin criterio observable"],
  [/(guapa|guapo|aspecto|presencia)/, "apariencia"]
];

const candidateInput = z.looseObject({
  name: z.string().trim().min(1).max(200),
  scores: z.record(z.string(), z.number().min(0).max(5)),
  evidence: z.array(z.string().max(400)).max(20).default([]),
  notes: z.string().max(4000).default("")
});

registerTool({
  id: "hiring.score_candidates",
  name: "Evaluación ciega de candidaturas",
  description: "Puntúa candidaturas con criterios ponderados y códigos anónimos, ignora atributos protegidos y corre controles de sesgo. Recomienda; la decisión es siempre humana.",
  category: "talento",
  risk: "write",
  input: z.object({
    role: z.string().trim().min(1).max(140),
    candidates: z.array(candidateInput).min(1).max(500),
    criteria: z.array(z.object({ key: z.string().min(1).max(40), label: z.string().min(1).max(160), weight: z.number().min(0).max(100) })).min(1).max(15).default(DEFAULT_CRITERIA),
    advanceThreshold: z.number().min(0).max(5).default(3.5),
    holdThreshold: z.number().min(0).max(5).default(2.5)
  }),
  async handler(input, ctx) {
    const weightSum = input.criteria.reduce((sum, item) => sum + item.weight, 0);
    const protectedSeen = new Set<string>();
    const biasedNotes: string[] = [];
    const missingScores: string[] = [];
    const scored = input.candidates.map((candidate, index) => {
      const code = `C-${String(index + 1).padStart(2, "0")}`;
      for (const attribute of PROTECTED) if (candidate[attribute] !== undefined) protectedSeen.add(attribute);
      for (const [pattern, label] of BIASED_NOTES) if (pattern.test(fold(candidate.notes))) biasedNotes.push(`${code}: comentario sobre ${label}`);
      const missing = input.criteria.filter((criterion) => candidate.scores[criterion.key] === undefined).map((criterion) => criterion.label);
      if (missing.length) missingScores.push(`${code}: sin puntaje en ${missing.join(", ")}`);
      const total = weightSum ? round(input.criteria.reduce((sum, criterion) => sum + (candidate.scores[criterion.key] ?? 0) * criterion.weight, 0) / weightSum, 2) : 0;
      const scores = Object.fromEntries(input.criteria.map((criterion) => [criterion.key, candidate.scores[criterion.key] ?? 0]));
      return {
        code, name: candidate.name, scores, total, evidence: candidate.evidence,
        recommendation: total >= input.advanceThreshold ? "avanzar" as const : total >= input.holdThreshold ? "en_espera" as const : "descartar" as const
      };
    }).sort((a, b) => b.total - a.total);
    const biasChecks = [
      { check: "Atributos protegidos excluidos de la evaluación", passed: true, detail: protectedSeen.size ? `Se ignoraron: ${[...protectedSeen].join(", ")}.` : "No venían atributos protegidos." },
      { check: "Criterios ponderados que suman 100", passed: weightSum === 100, detail: `Suman ${weightSum}.` },
      { check: "Todas las candidaturas evaluadas con los mismos criterios", passed: !missingScores.length, detail: missingScores.join("; ") || undefined },
      { check: "Notas de entrevista sin comentarios sesgados", passed: !biasedNotes.length, detail: biasedNotes.join("; ") || undefined }
    ];
    const biasIssues = biasChecks.filter((item) => !item.passed).length;
    const top = scored[0]!;
    const summaryMarkdown = md(
      `## Evaluación ciega: ${input.role}`,
      table(["Código", ...input.criteria.map((criterion) => `${criterion.label} (${criterion.weight} %)`), "Total", "Recomendación"],
        scored.map((candidate) => [candidate.code, ...input.criteria.map((criterion) => candidate.scores[criterion.key] ?? 0), candidate.total, candidate.recommendation])),
      `### Controles de sesgo\n${bullets(biasChecks.map((item) => `${item.passed ? "✓" : "⚠"} ${item.check}${item.detail ? `: ${item.detail}` : ""}`))}`,
      "_Recomendación orientativa: la decisión la toma una persona del equipo. Los nombres sólo se ven en la sala._"
    );
    const saved = await saveArtifact(ctx, {
      type: "candidate_scorecard", title: `Candidaturas: ${input.role}`, note: "Evaluación ciega",
      content: { role: input.role, criteria: input.criteria, candidates: scored, biasChecks, blind: true, status: "in_review", summaryMarkdown }
    });
    return savedOutput(saved, { topCode: top.code, topTotal: top.total, biasIssues, advance: scored.filter((item) => item.recommendation === "avanzar").map((item) => item.code), markdown: summaryMarkdown },
      `Evalué ${scored.length} candidaturas; ${biasIssues} alertas de sesgo.`);
  }
});

registerTool({
  id: "hiring.record_decision",
  name: "Registrar decisión de contratación",
  description: "Registra la decisión humana sobre una candidatura (quién decidió y cuándo, tomado de la aprobación del flujo).",
  category: "talento",
  risk: "write",
  input: z.object({ artifactId: z.string().uuid(), candidateCode: z.string().min(1).max(20), outcome: z.enum(decisionValues).default("oferta"), runId: z.string().uuid(), stepId: z.string().min(1).max(60) }),
  async handler(input, ctx) {
    const card = await findArtifact(ctx, "candidate_scorecard", input.artifactId);
    if (!card?.currentRevision) throw badRequest("no_scorecard", "No encontramos la evaluación.");
    const [step] = await ctx.db.query<{ decided_by_type: "human" | "agent" | null; decided_by_id: string | null; finished_at: Date | string | null }>(
      `SELECT s.decided_by_type, s.decided_by_id, s.finished_at FROM workflow_run_step s JOIN workflow_run w ON w.id = s.run_id
        WHERE w.id = $1 AND w.room_id = $2 AND s.step_id = $3 AND s.type = 'human_approval' AND s.status = 'succeeded'`,
      [input.runId, ctx.roomId, input.stepId]
    );
    if (step?.decided_by_type !== "human" || !step.decided_by_id) throw badRequest("human_decision_required", "La decisión de contratación la tiene que tomar una persona.");
    const decider = { type: "human" as const, id: step.decided_by_id };
    const name = (await findPeople(ctx.db, ctx.actor.orgId, [decider])).get(personKey(decider))?.name;
    const content = card.currentRevision.content as Record<string, unknown>;
    const decidedAt = step.finished_at ? new Date(step.finished_at).toISOString() : new Date().toISOString();
    const saved = await saveArtifact(ctx, {
      type: "candidate_scorecard", title: card.title, artifactId: card.id, note: "Decisión registrada",
      content: {
        ...content, status: "decided", decision: { candidateCode: input.candidateCode, outcome: input.outcome, decidedBy: name, decidedAt },
        summaryMarkdown: md(String(content.summaryMarkdown ?? ""), `**Decisión:** ${input.outcome} para ${input.candidateCode} (decidió ${name ?? "una persona del equipo"}).`)
      }
    });
    return savedOutput(saved, { decidedBy: name, outcome: input.outcome, candidateCode: input.candidateCode }, `Decisión registrada: ${input.outcome} para ${input.candidateCode}.`);
  }
});

// --- Onboarding 30-60-90 ---------------------------------------------------------------------------

registerTool({
  id: "onboarding.build_plan",
  name: "Plan de onboarding 30-60-90",
  description: "Arma el plan de incorporación en tres fases (aprender, contribuir, liderar) con tareas, responsables, fechas y checklist de accesos.",
  category: "talento",
  risk: "write",
  input: z.object({
    newHire: z.string().trim().min(1).max(200),
    role: z.string().trim().min(1).max(140),
    startDate: isoDate,
    manager: z.string().max(120).optional(),
    buddy: z.string().max(120).optional(),
    tools: z.array(z.string().trim().min(1).max(80)).max(30).default(["Correo y calendario", "Ágora", "Drive", "Herramienta de diseño", "Gestor de contraseñas"])
  }),
  async handler(input, ctx) {
    const manager = input.manager ?? "Responsable directo";
    const buddy = input.buddy ?? "Buddy asignado";
    const phases = [
      {
        name: "Días 1–30: aprender", goals: ["Entender clientes, procesos y herramientas.", "Conocer a cada persona del equipo."],
        tasks: [
          { task: "Bienvenida y recorrido por las salas de Ágora.", owner: manager, due: input.startDate, done: false },
          { task: "Leer la Soul de cada sala en la que participa.", owner: input.newHire, due: addDays(input.startDate, 3), done: false },
          { task: "Café con cada integrante del equipo.", owner: buddy, due: addDays(input.startDate, 14), done: false },
          { task: "Primera entrega pequeña con acompañamiento.", owner: input.newHire, due: addDays(input.startDate, 21), done: false },
          { task: "Revisión de los 30 días.", owner: manager, due: addDays(input.startDate, 30), done: false }
        ]
      },
      {
        name: "Días 31–60: contribuir", goals: ["Llevar entregas propias de punta a punta."],
        tasks: [
          { task: "Asumir un proyecto con supervisión ligera.", owner: input.newHire, due: addDays(input.startDate, 45), done: false },
          { task: "Revisión de los 60 días.", owner: manager, due: addDays(input.startDate, 60), done: false }
        ]
      },
      {
        name: "Días 61–90: liderar", goals: ["Proponer una mejora al proceso del equipo."],
        tasks: [
          { task: "Presentar una mejora al equipo.", owner: input.newHire, due: addDays(input.startDate, 80), done: false },
          { task: "Revisión de los 90 días y objetivos del semestre.", owner: manager, due: addDays(input.startDate, 90), done: false }
        ]
      }
    ];
    const accessChecklist = input.tools.map((item) => ({ item, done: false }));
    const summaryMarkdown = md(
      `## Onboarding de ${input.role} — empieza el ${input.startDate}`,
      `Responsable: ${manager} · Buddy: ${buddy}`,
      ...phases.map((phase) => `### ${phase.name}\n${table(["Tarea", "Responsable", "Fecha"], phase.tasks.map((task) => [task.task, task.owner, task.due]))}`),
      `### Accesos el primer día\n${bullets(input.tools)}`
    );
    const saved = await saveArtifact(ctx, {
      type: "onboarding_plan", title: `Onboarding ${input.role} ${input.startDate}`, note: "Plan 30-60-90",
      content: { newHire: input.newHire, role: input.role, startDate: input.startDate, manager: input.manager, buddy: input.buddy, phases, accessChecklist, status: "draft", summaryMarkdown }
    });
    return savedOutput(saved, { tasks: phases.reduce((sum, phase) => sum + phase.tasks.length, 0), markdown: summaryMarkdown }, `Plan 30-60-90 con ${phases.length} fases.`);
  }
});
