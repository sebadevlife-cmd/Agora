import { z } from "zod";
import { currency, isoDate, label, owner, piece, text } from "../_shared/content.ts";

export const jobDescriptionSchema = piece({
  role: label(140),
  team: label(120),
  level: text(60).optional(),
  location: text(120).optional(),
  modality: z.enum(["presencial", "hibrido", "remoto"]).default("hibrido"),
  mission: label(1000),
  responsibilities: z.array(label(400)).min(1).max(20),
  mustHave: z.array(label(300)).min(1).max(12),
  niceToHave: z.array(label(300)).max(12).default([]),
  salaryRange: z.object({ min: z.number().min(0), max: z.number().min(0), currency }).optional(),
  inclusiveLanguage: z.object({ score: z.number().min(0).max(100), flags: z.array(text(300)).max(30) }),
  status: z.enum(["draft", "approved", "published"]).default("draft")
});

export const decisionValues = ["oferta", "en_espera", "descartar"] as const;

export const candidateScorecardSchema = piece({
  role: label(140),
  criteria: z.array(z.object({ key: label(40), label: label(160), weight: z.number().min(0).max(100) })).min(1).max(15),
  candidates: z.array(z.object({
    code: label(20),
    name: text(200).optional(),
    scores: z.record(z.string(), z.number().min(0).max(5)),
    total: z.number().min(0).max(5),
    evidence: z.array(text(400)).max(20).default([]),
    recommendation: z.enum(["avanzar", "en_espera", "descartar"])
  })).max(500),
  biasChecks: z.array(z.object({ check: label(200), passed: z.boolean(), detail: text(600).optional() })).max(20),
  blind: z.boolean().default(true),
  decision: z.object({ candidateCode: label(20), outcome: z.enum(decisionValues), decidedBy: owner, decidedAt: z.string().optional() }).optional(),
  status: z.enum(["in_review", "decided"]).default("in_review")
});

export const onboardingPlanSchema = piece({
  newHire: label(200),
  role: label(140),
  startDate: isoDate,
  manager: text(120).optional(),
  buddy: text(120).optional(),
  phases: z.array(z.object({
    name: label(80),
    goals: z.array(label(300)).max(10),
    tasks: z.array(z.object({ task: label(300), owner, due: isoDate, done: z.boolean().default(false) })).max(40)
  })).min(1).max(6),
  accessChecklist: z.array(z.object({ item: label(200), done: z.boolean().default(false) })).max(40).default([]),
  status: z.enum(["draft", "approved", "in_progress", "done"]).default("draft")
});
