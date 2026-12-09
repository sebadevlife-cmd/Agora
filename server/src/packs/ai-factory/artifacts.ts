import { z } from "zod";
import { registerArtifactContent } from "../../modules/packs/index.ts";

/**
 * Tipos de pieza de la fábrica de software. Cada contenido lleva `summaryMarkdown`,
 * que el servidor recalcula siempre a partir de los campos: los renderers del front
 * pueden mostrarlo tal cual mientras no exista una vista específica.
 */

const str = (max: number) => z.string().max(max);
const list = <T extends z.ZodType>(item: T, max = 100) => z.array(item).max(max).default([]);
const iso = z.string().max(40);

export const AIFACTORY_ARTIFACT_TYPES = [
  "spec", "adr", "code_change", "test_report", "security_report", "runbook", "incident_postmortem", "automation_flow"
] as const;
export type AiFactoryArtifactType = (typeof AIFACTORY_ARTIFACT_TYPES)[number];

export const severities = ["critical", "high", "medium", "low", "info"] as const;
export type Severity = (typeof severities)[number];

// --- spec ---------------------------------------------------------------------

const specShape = z.object({
  title: str(200).default(""),
  problem: str(8000).default(""),
  goals: list(str(500)),
  nonGoals: list(str(500)),
  requirements: list(z.object({
    id: str(20),
    text: str(2000),
    priority: z.enum(["must", "should", "could"]).default("must")
  })),
  acceptanceCriteria: list(z.object({
    id: str(20),
    text: str(2000),
    status: z.enum(["pending", "met", "failed"]).default("pending")
  })),
  stakeholders: list(str(200), 30),
  openQuestions: list(str(1000), 50),
  summaryMarkdown: str(40_000).optional()
});

// --- adr ----------------------------------------------------------------------

const adrShape = z.object({
  number: z.number().int().min(1).optional(),
  title: str(200).default(""),
  status: z.enum(["proposed", "accepted", "rejected", "superseded", "deprecated"]).default("proposed"),
  date: iso.optional(),
  context: str(10_000).default(""),
  decision: str(10_000).default(""),
  alternatives: list(z.object({ option: str(300), pros: list(str(500), 20), cons: list(str(500), 20) }), 20),
  consequences: list(str(1000), 50),
  deciders: list(str(120), 20),
  summaryMarkdown: str(40_000).optional()
});

// --- code_change ---------------------------------------------------------------

export const ciStatuses = ["pending", "running", "success", "failure", "cancelled", "unknown"] as const;

export const changedFileSchema = z.object({
  path: str(400),
  status: z.enum(["added", "modified", "deleted", "renamed"]).default("modified"),
  previousPath: str(400).optional(),
  /** Diff unificado (---/+++/@@). */
  diff: str(200_000).default(""),
  /** Contenido completo nuevo: lo usan el sandbox y el SAST. */
  content: str(200_000).optional(),
  additions: z.number().int().min(0).optional(),
  deletions: z.number().int().min(0).optional()
});

const codeChangeShape = z.object({
  repo: str(200).default(""),
  baseBranch: str(200).default("main"),
  branch: str(200).default(""),
  title: str(300).default(""),
  description: str(20_000).default(""),
  files: list(changedFileSchema, 300),
  commits: list(z.object({ sha: str(64), message: str(2000) }), 100),
  pr: z.object({
    number: z.number().int().min(1),
    url: str(500),
    state: z.enum(["draft", "open", "merged", "closed"]).default("open"),
    mergedSha: str(64).optional()
  }).nullable().default(null),
  ci: z.object({
    status: z.enum(ciStatuses).default("pending"),
    checks: list(z.object({ name: str(200), status: str(40), conclusion: str(40).nullable().default(null), url: str(500).optional() }), 50)
  }).default({ status: "pending", checks: [] }),
  review: z.object({
    status: z.enum(["pending", "approved", "changes_requested"]).default("pending"),
    comments: list(z.object({
      author: str(120).default(""),
      body: str(5000).default(""),
      path: str(400).optional(),
      line: z.number().int().min(1).optional(),
      resolved: z.boolean().default(false)
    }), 200)
  }).default({ status: "pending", comments: [] }),
  mode: z.enum(["mock", "live"]).optional(),
  summaryMarkdown: str(40_000).optional()
});

// --- test_report ---------------------------------------------------------------

const testReportShape = z.object({
  suite: str(200).default(""),
  command: str(1000).default(""),
  runner: str(60).default(""),
  status: z.enum(["passed", "failed", "error", "timeout"]).default("error"),
  totals: z.object({
    total: z.number().int().min(0).default(0),
    passed: z.number().int().min(0).default(0),
    failed: z.number().int().min(0).default(0),
    skipped: z.number().int().min(0).default(0)
  }).default({ total: 0, passed: 0, failed: 0, skipped: 0 }),
  durationMs: z.number().min(0).default(0),
  cases: list(z.object({
    name: str(500),
    status: z.enum(["passed", "failed", "skipped"]),
    durationMs: z.number().min(0).optional(),
    message: str(4000).optional()
  }), 500),
  coverage: z.object({ lines: z.number().min(0).max(100).optional(), branches: z.number().min(0).max(100).optional() }).optional(),
  outputExcerpt: str(20_000).default(""),
  codeChangeArtifactId: z.string().uuid().optional(),
  ranAt: iso.optional(),
  summaryMarkdown: str(40_000).optional()
});

// --- security_report -------------------------------------------------------------

export const findingSchema = z.object({
  id: str(80),
  ruleId: str(200),
  title: str(500),
  severity: z.enum(severities),
  cwe: str(40).optional(),
  file: str(400).optional(),
  line: z.number().int().min(1).optional(),
  snippet: str(1000).optional(),
  recommendation: str(2000).optional(),
  package: str(200).optional(),
  status: z.enum(["open", "triaged", "fixed", "accepted_risk", "false_positive"]).default("open")
});
export type Finding = z.infer<typeof findingSchema>;

const securityReportShape = z.object({
  scanner: str(60).default(""),
  target: str(500).default(""),
  status: z.enum(["clean", "findings", "error"]).default("clean"),
  findings: list(findingSchema, 1000),
  totals: z.record(z.enum(severities), z.number().int().min(0)).optional(),
  scannedFiles: z.number().int().min(0).default(0),
  ranAt: iso.optional(),
  summaryMarkdown: str(40_000).optional()
});

// --- runbook ---------------------------------------------------------------------

const runbookShape = z.object({
  title: str(200).default(""),
  service: str(200).default(""),
  purpose: str(4000).default(""),
  prerequisites: list(str(1000), 50),
  steps: list(z.object({
    title: str(300),
    command: str(2000).optional(),
    expected: str(2000).optional(),
    rollback: str(2000).optional()
  }), 100),
  escalation: list(str(500), 20),
  lastVerifiedAt: iso.optional(),
  summaryMarkdown: str(40_000).optional()
});

// --- incident_postmortem -----------------------------------------------------------

const incidentShape = z.object({
  title: str(200).default(""),
  severity: z.enum(["sev1", "sev2", "sev3", "sev4"]).default("sev3"),
  status: z.enum(["investigating", "mitigated", "resolved", "postmortem"]).default("investigating"),
  startedAt: iso.optional(),
  resolvedAt: iso.optional(),
  impact: str(4000).default(""),
  detection: str(4000).default(""),
  timeline: list(z.object({ at: iso, event: str(1000) }), 300),
  rootCause: str(8000).default(""),
  mitigation: str(8000).default(""),
  comms: list(str(2000), 50),
  actionItems: list(z.object({ text: str(1000), owner: str(120).optional(), due: iso.optional(), status: z.enum(["open", "done"]).default("open") }), 100),
  lessons: list(str(1000), 50),
  summaryMarkdown: str(40_000).optional()
});

// --- automation_flow ---------------------------------------------------------------

export const flowNodeSchema = z.object({
  id: str(80),
  name: str(200).default(""),
  /** Tipo estilo n8n: webhook, set, if, httpRequest, code, slack, email... */
  type: str(120),
  parameters: z.record(z.string(), z.unknown()).default({}),
  position: z.tuple([z.number(), z.number()]).optional()
});
export const flowEdgeSchema = z.object({ from: str(80), to: str(80), output: z.union([z.number().int().min(0), str(40)]).optional() });

const automationShape = z.object({
  name: str(200).default(""),
  description: str(4000).default(""),
  status: z.enum(["draft", "tested", "active", "inactive"]).default("draft"),
  trigger: z.object({ type: z.enum(["webhook", "cron", "manual", "event"]).default("manual"), config: z.record(z.string(), z.unknown()).default({}) })
    .default({ type: "manual", config: {} }),
  nodes: list(flowNodeSchema, 200),
  edges: list(flowEdgeSchema, 400),
  samplePayload: z.unknown().optional(),
  lastTest: z.object({ ok: z.boolean(), at: iso, path: list(str(80), 200), output: z.unknown().optional(), error: str(2000).optional() }).optional(),
  n8n: z.object({ workflowId: str(80), active: z.boolean().default(false), url: str(500).optional() }).optional(),
  summaryMarkdown: str(40_000).optional()
});

// --- Resúmenes en Markdown -----------------------------------------------------------

const bullets = (items: readonly string[]) => items.map((item) => `- ${item}`).join("\n");
const section = (title: string, body: string) => (body.trim() ? `\n\n## ${title}\n${body}` : "");
const severityLabel: Record<Severity, string> = { critical: "Crítica", high: "Alta", medium: "Media", low: "Baja", info: "Info" };

type Spec = z.infer<typeof specShape>;
type Adr = z.infer<typeof adrShape>;
type CodeChange = z.infer<typeof codeChangeShape>;
type TestReport = z.infer<typeof testReportShape>;
type SecurityReport = z.infer<typeof securityReportShape>;
type Runbook = z.infer<typeof runbookShape>;
type Incident = z.infer<typeof incidentShape>;
type Automation = z.infer<typeof automationShape>;

export const countBySeverity = (findings: readonly Pick<Finding, "severity" | "status">[]) => {
  const totals = Object.fromEntries(severities.map((s) => [s, 0])) as Record<Severity, number>;
  for (const finding of findings) if (finding.status === "open" || finding.status === "triaged") totals[finding.severity] += 1;
  return totals;
};

const summaries: Record<AiFactoryArtifactType, (c: any) => string> = {
  spec: (c: Spec) =>
    `# ${c.title || "Especificación"}` +
    section("Problema", c.problem) +
    section("Objetivos", bullets(c.goals)) +
    section("Fuera de alcance", bullets(c.nonGoals)) +
    section("Requisitos", bullets(c.requirements.map((r) => `**${r.id}** (${r.priority}) ${r.text}`))) +
    section("Criterios de aceptación", c.acceptanceCriteria.map((a) => `- [${a.status === "met" ? "x" : " "}] **${a.id}** ${a.text}`).join("\n")) +
    section("Preguntas abiertas", bullets(c.openQuestions)),
  adr: (c: Adr) =>
    `# ADR${c.number ? ` ${String(c.number).padStart(4, "0")}` : ""}: ${c.title || "Sin título"}\n\n**Estado:** ${c.status}${c.date ? ` · ${c.date}` : ""}` +
    section("Contexto", c.context) +
    section("Decisión", c.decision) +
    section("Alternativas", c.alternatives.map((a) => `- **${a.option}**${a.pros.length ? ` · a favor: ${a.pros.join("; ")}` : ""}${a.cons.length ? ` · en contra: ${a.cons.join("; ")}` : ""}`).join("\n")) +
    section("Consecuencias", bullets(c.consequences)),
  code_change: (c: CodeChange) => {
    const adds = c.files.reduce((sum, f) => sum + (f.additions ?? 0), 0);
    const dels = c.files.reduce((sum, f) => sum + (f.deletions ?? 0), 0);
    return `# ${c.title || "Cambio de código"}\n\n` +
      `**Repo:** ${c.repo || "—"} · **Rama:** \`${c.branch || "—"}\` → \`${c.baseBranch}\`` +
      `${c.pr ? ` · **PR:** [#${c.pr.number}](${c.pr.url}) (${c.pr.state})` : ""} · **CI:** ${c.ci.status} · **Revisión:** ${c.review.status}` +
      `${c.mode === "mock" ? " · _modo simulado_" : ""}` +
      section("Descripción", c.description) +
      section(`Archivos (${c.files.length}, +${adds} −${dels})`, bullets(c.files.map((f) => `\`${f.path}\` (${f.status}${f.additions !== undefined ? `, +${f.additions} −${f.deletions ?? 0}` : ""})`))) +
      section("Checks", bullets(c.ci.checks.map((check) => `${check.name}: ${check.conclusion ?? check.status}`))) +
      section("Comentarios de revisión", bullets(c.review.comments.filter((x) => x.body).map((x) => `${x.author || "Revisión"}${x.path ? ` (${x.path}${x.line ? `:${x.line}` : ""})` : ""}: ${x.body}`)));
  },
  test_report: (c: TestReport) =>
    `# Pruebas: ${c.suite || "suite"} — ${c.status === "passed" ? "✅ pasaron" : c.status === "failed" ? "❌ fallaron" : c.status === "timeout" ? "⏱️ tiempo agotado" : "⚠️ error"}\n\n` +
    `${c.totals.passed}/${c.totals.total} OK · ${c.totals.failed} fallidas · ${c.totals.skipped} omitidas · ${Math.round(c.durationMs)} ms` +
    `${c.command ? `\n\n\`${c.command}\`` : ""}` +
    section("Casos fallidos", bullets(c.cases.filter((x) => x.status === "failed").map((x) => `${x.name}${x.message ? `: ${x.message.split("\n")[0]}` : ""}`))),
  security_report: (c: SecurityReport) => {
    const totals = countBySeverity(c.findings);
    const open = c.findings.filter((f) => f.status === "open" || f.status === "triaged");
    return `# Seguridad (${c.scanner || "scanner"}) — ${c.status === "clean" ? "sin hallazgos" : c.status === "error" ? "error" : `${open.length} hallazgos abiertos`}\n\n` +
      `Objetivo: ${c.target || "—"} · Archivos analizados: ${c.scannedFiles}\n\n` +
      severities.map((s) => `${severityLabel[s]}: ${totals[s]}`).join(" · ") +
      section("Hallazgos", bullets(c.findings.map((f) =>
        `**${severityLabel[f.severity]}** ${f.title}${f.cwe ? ` (${f.cwe})` : ""}${f.file ? ` — \`${f.file}${f.line ? `:${f.line}` : ""}\`` : ""}${f.package ? ` — paquete ${f.package}` : ""} · ${f.status}`)));
  },
  runbook: (c: Runbook) =>
    `# Runbook: ${c.title || c.service || "operación"}` +
    section("Para qué", c.purpose) +
    section("Antes de empezar", bullets(c.prerequisites)) +
    section("Pasos", c.steps.map((s, i) => `${i + 1}. **${s.title}**${s.command ? `\n   \`${s.command}\`` : ""}${s.expected ? `\n   Esperado: ${s.expected}` : ""}${s.rollback ? `\n   Revertir: ${s.rollback}` : ""}`).join("\n")) +
    section("Escalamiento", bullets(c.escalation)),
  incident_postmortem: (c: Incident) =>
    `# ${c.severity.toUpperCase()} · ${c.title || "Incidente"} (${c.status})` +
    section("Impacto", c.impact) +
    section("Detección", c.detection) +
    section("Línea de tiempo", bullets(c.timeline.map((t) => `${t.at} — ${t.event}`))) +
    section("Causa raíz", c.rootCause) +
    section("Mitigación", c.mitigation) +
    section("Comunicación", bullets(c.comms)) +
    section("Acciones", c.actionItems.map((a) => `- [${a.status === "done" ? "x" : " "}] ${a.text}${a.owner ? ` (${a.owner})` : ""}`).join("\n")) +
    section("Aprendizajes", bullets(c.lessons)),
  automation_flow: (c: Automation) =>
    `# Automatización: ${c.name || "flujo"} (${c.status})\n\nDisparador: ${c.trigger.type} · ${c.nodes.length} nodos · ${c.edges.length} conexiones` +
    `${c.n8n ? ` · n8n ${c.n8n.workflowId}${c.n8n.active ? " (activo)" : ""}` : ""}` +
    section("Descripción", c.description) +
    section("Nodos", bullets(c.nodes.map((n) => `\`${n.id}\` ${n.name || n.type} (${n.type})`))) +
    section("Última prueba", c.lastTest ? `${c.lastTest.ok ? "OK" : "Falló"} el ${c.lastTest.at}: ${c.lastTest.path.join(" → ")}${c.lastTest.error ? `\n${c.lastTest.error}` : ""}` : "")
};

const shapes = {
  spec: specShape,
  adr: adrShape,
  code_change: codeChangeShape,
  test_report: testReportShape,
  security_report: securityReportShape,
  runbook: runbookShape,
  incident_postmortem: incidentShape,
  automation_flow: automationShape
} satisfies Record<AiFactoryArtifactType, z.ZodType>;

export const contentSchemas = Object.fromEntries(
  AIFACTORY_ARTIFACT_TYPES.map((type) => [
    type,
    (shapes[type] as z.ZodType<Record<string, unknown>>).transform((content) => ({
      ...content,
      summaryMarkdown: summaries[type](content).slice(0, 40_000)
    }))
  ])
) as unknown as Record<AiFactoryArtifactType, z.ZodType<Record<string, unknown>>>;

export const isAiFactoryType = (type: string): type is AiFactoryArtifactType =>
  (AIFACTORY_ARTIFACT_TYPES as readonly string[]).includes(type);

for (const type of AIFACTORY_ARTIFACT_TYPES) registerArtifactContent(type, contentSchemas[type]);

// --- Normalización amable (entradas de flujos y de personas no técnicas) ----------------

const asArray = (value: unknown): unknown[] =>
  Array.isArray(value) ? value : typeof value === "string" && value.trim() ? value.split(/\n+/).map((s) => s.replace(/^\s*[-*•]\s*/, "").trim()).filter(Boolean) : [];

/**
 * Acepta listas de texto donde el esquema pide objetos (requisitos y criterios como
 * renglones) y completa ids. Así un flujo o una persona sin conocimientos técnicos
 * puede cargar una especificación escribiendo líneas.
 */
export function normalizeContent(type: AiFactoryArtifactType, raw: Record<string, unknown>): Record<string, unknown> {
  const content: Record<string, unknown> = { ...raw };
  const has = (key: string) => raw[key] !== undefined && raw[key] !== null;
  if (type === "spec") {
    if (has("requirements")) {
      content.requirements = asArray(raw.requirements).map((item, index) =>
        typeof item === "string" ? { id: `R${index + 1}`, text: item, priority: "must" } : item);
    }
    if (has("acceptanceCriteria")) {
      content.acceptanceCriteria = asArray(raw.acceptanceCriteria).map((item, index) =>
        typeof item === "string" ? { id: `AC${index + 1}`, text: item, status: "pending" } : item);
    }
    for (const key of ["goals", "nonGoals", "stakeholders", "openQuestions"]) if (has(key)) content[key] = asArray(raw[key]);
  }
  if (type === "adr") {
    for (const key of ["consequences", "deciders"]) if (has(key)) content[key] = asArray(raw[key]);
    if (has("alternatives")) {
      content.alternatives = asArray(raw.alternatives).map((item) => (typeof item === "string" ? { option: item, pros: [], cons: [] } : item));
    }
  }
  if (type === "runbook" || type === "incident_postmortem") {
    for (const key of ["prerequisites", "escalation", "comms", "lessons"]) if (has(key)) content[key] = asArray(raw[key]);
  }
  for (const [key, value] of Object.entries(content)) if (value === undefined || (value === null && !(type === "code_change" && key === "pr"))) delete content[key];
  delete content.summaryMarkdown;
  return content;
}
