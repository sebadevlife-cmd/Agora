import { z } from "zod";
import { driveCitation, isoDate, label, owner, piece, text } from "../_shared/content.ts";

export const riskLevels = ["bajo", "medio", "alto"] as const;
const riskLevel = z.enum(riskLevels);

const party = z.object({ name: label(200), role: text(120).optional(), representative: text(200).optional() });

export const clauseKinds = [
  "objeto", "precio_pago", "duracion_renovacion", "terminacion", "responsabilidad", "indemnidad", "penalizacion",
  "confidencialidad", "proteccion_datos", "propiedad_intelectual", "exclusividad", "no_competencia", "cesion",
  "ley_jurisdiccion", "otra"
] as const;

export const reviewedClauseSchema = z.object({
  id: label(40),
  kind: z.enum(clauseKinds),
  title: label(200),
  excerpt: text(1200),
  page: z.number().int().min(1).optional(),
  likelihood: z.number().int().min(1).max(3),
  impact: z.number().int().min(1).max(3),
  score: z.number().int().min(1).max(9),
  risk: riskLevel,
  issue: text(600).optional(),
  redline: z.object({ original: text(1200), proposed: text(1200), rationale: text(600) }).optional(),
  citation: driveCitation.optional()
});

export const legalReviewSchema = piece({
  document: z.object({ fileId: text(100).optional(), fileName: label(200), pages: z.number().int().min(1).optional() }),
  contractType: label(120),
  counterparty: text(200).optional(),
  parties: z.array(party).max(20).default([]),
  clauses: z.array(reviewedClauseSchema).max(300),
  missingClauses: z.array(z.object({ kind: z.enum(clauseKinds), issue: text(600) })).max(30).default([]),
  overallRisk: riskLevel,
  riskScore: z.number().min(0).max(100),
  recommendation: z.enum(["firmar", "negociar", "no_firmar"]),
  status: z.enum(["draft", "in_review", "approved", "changes_requested"]).default("draft"),
  reviewer: owner,
  decidedAt: z.string().optional()
});

export const caseFileSchema = piece({
  matter: label(300),
  caseNumber: text(80).optional(),
  jurisdiction: text(160).optional(),
  status: z.enum(["abierto", "en_curso", "cerrado"]).default("abierto"),
  parties: z.array(party).max(30).default([]),
  counterparty: text(200).optional(),
  timeline: z.array(z.object({ date: isoDate, event: label(600), citation: driveCitation.optional() })).max(500),
  deadlines: z.array(z.object({ date: isoDate, description: label(400), critical: z.boolean(), daysLeft: z.number().int().optional() })).max(100),
  documents: z.array(z.object({ fileName: label(200), fileId: text(100).optional(), pages: z.number().int().min(1).optional() })).max(200).default([]),
  strategy: text(4000).optional(),
  nextActions: z.array(z.object({ action: label(400), owner, due: isoDate.optional() })).max(50).default([])
});

export const arcoTypes = ["acceso", "rectificacion", "supresion", "oposicion", "limitacion", "portabilidad"] as const;

export const complianceChecklistSchema = piece({
  framework: z.enum(["RGPD", "fiscal", "otro"]),
  scope: label(300),
  items: z.array(z.object({
    id: label(40),
    requirement: label(400),
    reference: text(120).optional(),
    status: z.enum(["pendiente", "cumple", "parcial", "no_cumple", "no_aplica"]),
    evidence: text(600).optional(),
    owner,
    due: isoDate.optional()
  })).max(200),
  score: z.number().min(0).max(100).optional(),
  request: z.object({
    type: z.enum(arcoTypes),
    requesterName: label(200),
    channel: text(80).optional(),
    receivedAt: isoDate,
    deadline: isoDate,
    extensionMonths: z.number().int().min(0).max(2),
    identityVerified: z.boolean(),
    status: z.enum(["abierta", "cerrada"]),
    outcome: z.enum(["atendida", "parcial", "denegada"]).optional(),
    closedAt: isoDate.optional(),
    onTime: z.boolean().optional()
  }).optional()
});

export const dpiaSchema = piece({
  processing: label(300),
  purpose: label(600),
  legalBasis: label(200),
  dataCategories: z.array(label(120)).min(1).max(40),
  dataSubjects: z.array(label(120)).min(1).max(20),
  recipients: z.array(label(200)).max(30).default([]),
  internationalTransfers: text(600).optional(),
  necessity: text(2000).optional(),
  risks: z.array(z.object({
    risk: label(400),
    likelihood: z.number().int().min(1).max(3),
    severity: z.number().int().min(1).max(3),
    level: riskLevel,
    measures: z.array(label(400)).max(20)
  })).max(50),
  residualRisk: riskLevel,
  requiresPriorConsultation: z.boolean(),
  dpoOpinion: text(2000).optional(),
  status: z.enum(["draft", "approved"]).default("draft")
});
