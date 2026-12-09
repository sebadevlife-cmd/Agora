import { z } from "zod";
import { isoDate, label, owner, percent, piece, text } from "../_shared/content.ts";

export const priorities = ["P1", "P2", "P3", "P4"] as const;

export const ticketDigestSchema = piece({
  date: isoDate,
  tickets: z.array(z.object({
    id: label(40),
    subject: label(300),
    channel: text(40).optional(),
    category: label(80),
    impact: z.number().int().min(1).max(3),
    urgency: z.number().int().min(1).max(3),
    priority: z.enum(priorities),
    slaHours: z.number().min(0),
    dueAt: z.string(),
    breached: z.boolean(),
    team: label(80),
    escalate: z.boolean()
  })).max(1000),
  counts: z.record(z.string(), z.number().int().min(0)),
  breachedSla: z.number().int().min(0),
  themes: z.array(text(300)).max(30).default([])
});

export const kbArticleSchema = piece({
  audience: z.enum(["interno", "cliente", "alumno"]),
  category: label(80),
  problem: label(600),
  symptoms: z.array(label(300)).max(20),
  steps: z.array(label(600)).min(1).max(30),
  resolution: text(2000).optional(),
  relatedTickets: z.array(label(40)).max(200).default([]),
  tags: z.array(label(40)).max(20).default([]),
  status: z.enum(["draft", "published"]).default("draft"),
  publishedAt: z.string().optional()
});

export const csatReportSchema = piece({
  period: label(40),
  responses: z.number().int().min(0),
  csat: percent,
  target: percent,
  byChannel: z.array(z.object({ channel: label(40), responses: z.number().int().min(0), csat: percent })).max(20),
  detractorThemes: z.array(text(300)).max(20).default([]),
  actions: z.array(z.object({ action: label(400), owner })).max(20).default([])
});
