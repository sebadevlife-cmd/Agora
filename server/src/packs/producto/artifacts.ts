import { z } from "zod";
import { label, owner, percent, piece, text } from "../_shared/content.ts";

export const roadmapSchema = piece({
  horizon: label(80),
  method: z.literal("RICE"),
  items: z.array(z.object({
    id: label(40),
    title: label(200),
    problem: text(600).optional(),
    reach: z.number().min(0),
    impact: z.number().min(0).max(3),
    confidence: percent,
    effort: z.number().positive(),
    rice: z.number().min(0),
    bucket: z.enum(["ahora", "despues", "mas_adelante"]),
    owner
  })).max(200),
  themes: z.array(text(200)).max(20).default([])
});

export const prdSchema = piece({
  problem: label(2000),
  goals: z.array(label(400)).min(1).max(20),
  nonGoals: z.array(label(400)).max(20).default([]),
  personas: z.array(label(200)).max(10).default([]),
  requirements: z.array(z.object({ id: label(20), text: label(600), priority: z.enum(["must", "should", "could"]) })).min(1).max(100),
  acceptanceCriteria: z.array(label(600)).min(1).max(100),
  metrics: z.array(z.object({ name: label(200), baseline: text(80).optional(), target: label(80) })).max(20).default([]),
  risks: z.array(text(400)).max(30).default([]),
  openQuestions: z.array(text(400)).max(30).default([]),
  status: z.enum(["draft", "approved", "in_delivery"]).default("draft"),
  delivery: z.object({ workflow: label(80), roomId: z.string().uuid().optional(), runId: z.string().uuid().optional(), note: text(400).optional() }).optional()
});

export const researchSynthesisSchema = piece({
  question: label(400),
  method: label(120),
  participants: z.number().int().min(0),
  interviewees: z.array(z.object({ name: label(120), segment: text(80).optional() })).max(200).default([]),
  insights: z.array(z.object({
    id: label(20),
    theme: label(120),
    insight: label(600),
    evidence: z.number().int().min(0),
    segments: z.array(text(80)).max(20).default([]),
    quotes: z.array(text(400)).max(10).default([])
  })).max(50),
  opportunities: z.array(z.object({ id: label(20), title: label(200), insightIds: z.array(label(20)).max(20), reach: z.number().min(0), impact: z.number().min(0).max(3), confidence: percent, effort: z.number().positive() })).max(50),
  recommendations: z.array(text(400)).max(20).default([])
});
