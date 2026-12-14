import { z } from "zod";
import { isoDate, label, money, owner, percent, piece, text } from "../_shared/content.ts";

export const frameworks = ["BANT", "MEDDIC"] as const;

export const pipelineReviewSchema = piece({
  period: label(60),
  kind: z.enum(["pipeline", "lead_quality"]).default("pipeline"),
  stages: z.array(z.object({ stage: label(60), count: z.number().int().min(0), value: money.default(0) })).max(20).default([]),
  quality: z.array(z.object({
    country: z.string().regex(/^[A-Z]{2}$/),
    total: z.number().int().min(0),
    validEmailPct: percent,
    validPhonePct: percent,
    countryMatchPct: percent,
    duplicates: z.number().int().min(0),
    score: percent,
    ok: z.boolean()
  })).max(60).default([]),
  alerts: z.array(text(500)).max(50).default([]),
  actions: z.array(z.object({ action: label(500), owner, due: isoDate.optional() })).max(30).default([])
});

export const accountPlanSchema = piece({
  account: label(200),
  segment: text(120).optional(),
  country: z.string().regex(/^[A-Z]{2}$/).optional(),
  stage: z.enum(["lead", "nurture", "qualified", "opportunity", "proposal", "won", "lost"]).default("lead"),
  qualification: z.object({
    framework: z.enum(frameworks),
    score: percent,
    verdict: z.enum(["calificado", "nutrir", "descartar"]),
    criteria: z.array(z.object({ key: label(40), label: label(120), score: z.number().min(0).max(2), evidence: text(400).default("") })).max(10)
  }).optional(),
  stakeholders: z.array(z.object({ name: text(120).optional(), role: label(120), influence: z.enum(["alta", "media", "baja"]).default("media") })).max(20).default([]),
  goals: z.array(text(300)).max(10).default([]),
  nextSteps: z.array(z.object({ action: label(300), owner, due: isoDate.optional() })).max(20).default([]),
  risks: z.array(text(300)).max(10).default([])
});

export const outreachSequenceSchema = piece({
  segment: label(200),
  channel: z.enum(["email", "linkedin", "mixto"]),
  cadenceDays: z.number().int().min(1).max(30),
  audienceSize: z.number().int().min(0),
  steps: z.array(z.object({
    day: z.number().int().min(0).max(120),
    channel: z.enum(["email", "linkedin", "llamada"]),
    subject: text(200).optional(),
    body: text(3000),
    goal: text(200)
  })).min(1).max(12),
  status: z.enum(["draft", "approved", "scheduled", "sent"]).default("draft"),
  compliance: z.object({ legalBasis: text(200), optOut: z.boolean(), suppressionChecked: z.boolean() })
});
