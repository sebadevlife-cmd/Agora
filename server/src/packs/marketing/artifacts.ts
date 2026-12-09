import { z } from "zod";
import { registerArtifactContent } from "../../modules/artifacts/content.ts";

/**
 * Esquemas de contenido de las piezas de Marketing. Todas llevan `summaryMarkdown` y los
 * campos genéricos del prototipo (name, headline, subtitle, points) para que la interfaz
 * actual las muestre como documento hasta que lleguen los renderizadores propios.
 */

const short = (max = 300) => z.string().trim().max(max);
const id = z.string().trim().min(1).max(80);
const money = z.number().min(0).max(100_000_000);
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}/, "Usá fechas AAAA-MM-DD.");
const driveRef = z.object({ fileId: z.string().max(100), name: short(200).optional(), url: z.string().max(2000).optional() });

export const ui = {
  name: short(140).optional(),
  headline: short(240).optional(),
  subtitle: short(1000).optional(),
  points: z.array(short(1000)).max(200).optional(),
  color: z.string().regex(/^#[\da-f]{6}$/i).optional(),
  summaryMarkdown: z.string().max(20_000)
};

export const channels = ["meta", "google", "linkedin", "openai", "tiktok", "email", "whatsapp", "voice", "seo", "organic", "web"] as const;
const channel = z.enum(channels);

export const campaignBriefSchema = z.looseObject({
  ...ui,
  objective: short(500),
  hypothesis: short(1000).optional(),
  audience: z.array(z.object({ name: short(120), insight: short(500).optional(), pains: z.array(short(200)).max(10).default([]) })).max(10).default([]),
  offer: short(500).optional(),
  keyMessage: short(500).optional(),
  proofPoints: z.array(short(300)).max(10).default([]),
  channels: z.array(channel).max(11).default([]),
  budget: z.object({ total: money, currency: z.string().length(3).default("USD") }).optional(),
  kpis: z.array(z.object({ metric: short(60), target: z.union([z.number(), short(60)]) })).max(12).default([]),
  timeline: z.object({ start: isoDate.optional(), end: isoDate.optional() }).optional(),
  mandatories: z.array(short(300)).max(20).default([]),
  status: z.enum(["draft", "in_review", "approved"]).default("draft")
});

export const formatSizes = ["1080x1080", "1080x1350", "1080x1920", "1200x628", "1920x1080", "300x250", "728x90"] as const;

export const creativeSchema = z.looseObject({
  ...ui,
  campaign: short(140).optional(),
  concept: short(500),
  variants: z.array(z.object({
    key: z.string().regex(/^[A-Z][0-9]?$/, "Variantes A, B, C..."),
    angle: short(200),
    headline: short(200),
    body: short(2000),
    cta: short(60),
    formats: z.array(z.enum(formatSizes)).max(7).default(["1080x1080"]),
    images: z.array(driveRef).max(10).default([]),
    brandQa: z.object({ score: z.number().min(0).max(100), passed: z.boolean(), issues: z.array(short(300)).max(20) }).optional(),
    status: z.enum(["draft", "approved", "rejected", "live", "paused", "winner", "loser"]).default("draft")
  })).min(1).max(10),
  test: z.object({
    metric: short(60),
    minSamplePerVariant: z.number().int().min(0).max(10_000_000).optional(),
    winner: short(10).optional(),
    confidence: z.number().min(0).max(1).optional()
  }).optional()
});

export const contentCalendarSchema = z.looseObject({
  ...ui,
  month: z.string().regex(/^\d{4}-\d{2}$/, "Usá AAAA-MM."),
  pillars: z.array(short(120)).max(10).default([]),
  entries: z.array(z.object({
    date: isoDate,
    channel,
    format: short(60),
    topic: short(300),
    owner: short(80).optional(),
    status: z.enum(["idea", "draft", "approved", "scheduled", "published"]).default("idea"),
    assetRefs: z.array(driveRef).max(10).default([])
  })).max(400).default([])
});

export const sprintBoardSchema = z.looseObject({
  ...ui,
  sprint: short(80),
  objective: short(500),
  startsOn: isoDate.optional(),
  endsOn: isoDate.optional(),
  phase: z.enum(["hipotesis", "generacion", "curaduria", "despliegue", "feedback", "retro", "cerrado"]).default("hipotesis"),
  hypotheses: z.array(z.object({
    id,
    statement: short(600),
    metric: short(80),
    target: short(80).optional(),
    ice: z.object({ impact: z.number().min(1).max(10), confidence: z.number().min(1).max(10), ease: z.number().min(1).max(10) }).optional(),
    status: z.enum(["propuesta", "aprobada", "en_curso", "validada", "descartada"]).default("propuesta"),
    result: short(500).optional()
  })).max(20).default([]),
  tasks: z.array(z.object({
    id,
    title: short(200),
    owner: short(80),
    hypothesisId: id.optional(),
    status: z.enum(["todo", "doing", "review", "done", "blocked"]).default("todo"),
    due: isoDate.optional()
  })).max(100).default([])
});

export const adSetPlanSchema = z.looseObject({
  ...ui,
  campaign: short(140),
  currency: z.string().length(3).default("USD"),
  totalBudget: money,
  adSets: z.array(z.object({
    name: short(140),
    channel,
    objective: short(80),
    dailyBudget: money,
    audience: z.object({
      description: short(500),
      geo: z.array(short(60)).max(30).default([]),
      ageMin: z.number().int().min(13).max(65).optional(),
      ageMax: z.number().int().min(13).max(65).optional(),
      interests: z.array(short(80)).max(30).default([])
    }),
    variants: z.array(short(10)).max(10).default([]),
    bidStrategy: short(80).optional(),
    externalId: short(80).optional(),
    status: z.enum(["draft", "paused", "active"]).default("draft")
  })).min(1).max(30),
  tracking: z.object({ utmCampaign: short(120).optional(), pixelEvents: z.array(short(80)).max(10).default([]) }).optional()
});

export const reelScriptSchema = z.looseObject({
  ...ui,
  hook: short(300),
  durationSeconds: z.number().int().min(3).max(600),
  aspect: z.enum(["9:16", "1:1", "16:9", "4:5"]).default("9:16"),
  scenes: z.array(z.object({
    n: z.number().int().min(1),
    start: z.number().min(0),
    end: z.number().min(0),
    visual: short(500),
    voiceOver: short(1000).optional(),
    onScreenText: short(200).optional(),
    assets: z.array(driveRef).max(10).default([])
  })).min(1).max(60),
  music: short(200).optional(),
  cta: short(120).optional()
});

export const callCampaignSchema = z.looseObject({
  ...ui,
  source: z.object({
    system: z.enum(["odoo", "csv", "webhook"]).default("odoo"),
    dateFrom: isoDate.optional(),
    dateTo: isoDate.optional(),
    stages: z.array(short(80)).max(20).default([]),
    filters: z.record(z.string(), z.unknown()).optional()
  }),
  schedule: z.object({
    timezone: short(60).default("America/Argentina/Buenos_Aires"),
    windows: z.array(z.object({ days: z.array(z.enum(["lun", "mar", "mie", "jue", "vie", "sab", "dom"])).min(1), from: z.string().regex(/^\d{2}:\d{2}$/), to: z.string().regex(/^\d{2}:\d{2}$/) })).max(14).default([])
  }),
  script: z.object({ agent: short(120).optional(), opening: short(1000), goals: z.array(short(300)).max(10).default([]), objections: z.array(short(300)).max(20).default([]) }),
  retryPolicy: z.object({ maxAttempts: z.number().int().min(1).max(10), spacingHours: z.number().min(0).max(168), noAnswerOnly: z.boolean().default(true) }),
  status: z.enum(["draft", "approved", "running", "finished", "cancelled"]).default("draft"),
  batchId: short(120).optional(),
  results: z.object({
    leads: z.number().int().min(0),
    calls: z.number().int().min(0),
    connected: z.number().int().min(0),
    recovered: z.number().int().min(0),
    voicemail: z.number().int().min(0).optional(),
    noAnswer: z.number().int().min(0).optional(),
    avgDurationSeconds: z.number().min(0).optional(),
    recoveryRate: z.number().min(0).max(1),
    sentiment: z.object({ positive: z.number().int().min(0), neutral: z.number().int().min(0), negative: z.number().int().min(0) }).optional(),
    recordings: z.number().int().min(0).optional()
  }).optional()
});

export const kpiReportSchema = z.looseObject({
  ...ui,
  period: z.object({ from: isoDate, to: isoDate }),
  currency: z.string().length(3).default("USD"),
  kpis: z.object({
    spend: money.optional(),
    leads: z.number().int().min(0).optional(),
    cpl: z.number().min(0).optional(),
    conversions: z.number().int().min(0).optional(),
    conversionRate: z.number().min(0).max(1).optional(),
    revenue: money.optional(),
    roas: z.number().min(0).optional(),
    ltv: z.number().min(0).optional(),
    speedToLeadSeconds: z.number().min(0).optional(),
    revenuePerEmployee: z.number().min(0).optional(),
    emotionalAccuracy: z.number().min(0).max(1).optional()
  }),
  byChannel: z.array(z.object({ channel, spend: money, leads: z.number().int().min(0), cpl: z.number().min(0).nullable() })).max(20).default([]),
  alerts: z.array(short(300)).max(20).default([]),
  recommendations: z.array(short(500)).max(20).default([])
});

export const marketingArtifactSchemas = {
  campaign_brief: campaignBriefSchema,
  creative: creativeSchema,
  content_calendar: contentCalendarSchema,
  sprint_board: sprintBoardSchema,
  ad_set_plan: adSetPlanSchema,
  reel_script: reelScriptSchema,
  call_campaign: callCampaignSchema,
  kpi_report: kpiReportSchema
} as const;

export type MarketingArtifactType = keyof typeof marketingArtifactSchemas;
export const marketingArtifactTypes = Object.keys(marketingArtifactSchemas) as MarketingArtifactType[];

for (const [type, schema] of Object.entries(marketingArtifactSchemas)) {
  registerArtifactContent(type, schema as unknown as z.ZodType<Record<string, unknown>>);
}
