import { z } from "zod";
import { isoDate, label, owner, piece, text } from "../_shared/content.ts";

export const krStatus = z.enum(["not_started", "on_track", "at_risk", "off_track", "done"]);

export const okrTreeSchema = piece({
  period: z.object({ label: label(60), start: isoDate.optional(), end: isoDate.optional() }),
  objectives: z.array(z.object({
    id: label(40),
    title: label(300),
    owner,
    why: text(600).optional(),
    keyResults: z.array(z.object({
      id: label(40),
      title: label(300),
      unit: text(30).default(""),
      start: z.number(),
      target: z.number(),
      current: z.number(),
      owner,
      progress: z.number().min(0).max(1).optional(),
      status: krStatus.default("not_started"),
      lastCheckIn: isoDate.optional()
    })).min(1).max(8)
  })).min(1).max(10),
  lastReview: z.object({
    asOf: isoDate,
    expectedProgress: z.number().min(0).max(1),
    onTrack: z.number().int().min(0),
    atRisk: z.number().int().min(0),
    offTrack: z.number().int().min(0)
  }).optional()
});

export const strategicPlanSchema = piece({
  horizon: label(60),
  vision: text(1000).optional(),
  diagnosis: text(3000).optional(),
  themes: z.array(z.object({ title: label(200), rationale: text(800).default("") })).max(8).default([]),
  objectives: z.array(z.object({ title: label(300), why: text(800).default(""), owner })).max(10).default([]),
  initiatives: z.array(z.object({
    title: label(300), owner, theme: text(200).optional(), due: isoDate.optional(),
    status: z.enum(["proposed", "committed", "in_progress", "done", "dropped"]).default("proposed")
  })).max(40).default([]),
  risks: z.array(z.object({ risk: label(300), mitigation: text(500).default("") })).max(20).default([]),
  status: z.enum(["draft", "in_review", "approved"]).default("draft")
});

export const decisionRecordSchema = piece({
  status: z.enum(["proposed", "accepted", "rejected", "superseded"]).default("proposed"),
  date: isoDate,
  context: text(4000),
  options: z.array(z.object({ option: label(300), pros: z.array(text(300)).max(10).default([]), cons: z.array(text(300)).max(10).default([]) })).max(8).default([]),
  decision: text(2000),
  rationale: text(3000).default(""),
  owner,
  reviewDate: isoDate.optional(),
  consequences: z.array(text(500)).max(20).default([])
});

export const meetingMinutesSchema = piece({
  meeting: label(200),
  date: isoDate,
  attendees: z.array(label(120)).max(50).default([]),
  agenda: z.array(text(300)).max(30).default([]),
  decisions: z.array(text(500)).max(30).default([]),
  actions: z.array(z.object({
    owner: label(120), task: label(500), due: isoDate.optional(),
    status: z.enum(["open", "done", "blocked"]).default("open")
  })).max(50).default([]),
  notes: text(6000).optional()
});
