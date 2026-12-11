import { z } from "zod";
import { badRequest } from "../../lib/errors.ts";
import * as artifacts from "../../modules/artifacts/service.ts";
import { registerTool, type ToolContext } from "../../modules/packs/index.ts";
import { channels as knownChannels, marketingArtifactSchemas, marketingArtifactTypes, type MarketingArtifactType } from "./artifacts.ts";
import type { CallResult } from "./connectors/outreach.ts";
import { rememberSensitiveNames } from "./pii.ts";
import { withPresentation } from "./present.ts";

/**
 * Tools deterministas del pack: arman y guardan las piezas tipadas (brief, tablero, plan de
 * anuncios, campaña de llamadas, informe de KPIs...) a partir de entradas y salidas de otros
 * pasos. Los workflows las usan para que el resultado no dependa del modelo.
 */

const today = () => new Date().toISOString().slice(0, 10);
const addDays = (isoDay: string, days: number) => new Date(Date.parse(`${isoDay}T12:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const round = (value: number, digits = 2) => Math.round(value * 10 ** digits) / 10 ** digits;

/** Crea la pieza o le agrega una versión (por id, o por tipo + título en la sala). */
export async function upsertMarketingArtifact(
  ctx: Pick<ToolContext, "db" | "actor" | "roomId">,
  input: { type: MarketingArtifactType; title: string; content: Record<string, unknown>; artifactId?: string; note?: string }
) {
  const content = withPresentation(input.type, { ...input.content, name: input.content.name ?? input.title });
  const parsed = marketingArtifactSchemas[input.type].safeParse(content);
  if (!parsed.success) {
    const issues = parsed.error.issues.slice(0, 6).map((issue) => `${issue.path.join(".") || "root"}: ${issue.message}`).join("; ");
    throw badRequest("invalid_content", `El contenido no respeta el formato de la pieza (${issues}).`, {
      issues: parsed.error.issues.slice(0, 10).map((issue) => ({ path: issue.path.join("."), message: issue.message }))
    });
  }
  const existing = input.artifactId
    ? await artifacts.getArtifact(ctx.db, ctx.actor, ctx.roomId, input.artifactId)
    : (await artifacts.listArtifacts(ctx.db, ctx.actor, ctx.roomId)).find((item) => item.type === input.type && item.title === input.title);
  if (existing) {
    if (existing.type !== input.type) throw badRequest("artifact_type_mismatch", "La pieza indicada es de otro tipo.");
    const { revision } = await artifacts.createRevision(ctx.db, ctx.actor, ctx.roomId, existing.id, {
      baseRevisionId: existing.currentRevisionId, content: parsed.data, note: input.note ?? "Actualización", title: input.title
    });
    return { artifactId: existing.id, revisionId: revision.id, label: revision.label, created: false, content: parsed.data };
  }
  const created = await artifacts.createArtifact(ctx.db, ctx.actor, ctx.roomId, {
    type: input.type, title: input.title, content: parsed.data, note: input.note ?? "Primera versión"
  });
  return { artifactId: created.id, revisionId: created.currentRevisionId, label: created.currentRevision?.label ?? "v1.0", created: true, content: parsed.data };
}

const saved = (type: string, result: Awaited<ReturnType<typeof upsertMarketingArtifact>>, title: string) => ({
  data: { artifactId: result.artifactId, revisionId: result.revisionId, label: result.label, created: result.created, content: result.content },
  artifactId: result.artifactId,
  revisionId: result.revisionId,
  summary: `${result.created ? "Creé" : "Actualicé"} «${title}» (${type}, ${result.label}).`
});

const typeEnum = z.enum(marketingArtifactTypes as [MarketingArtifactType, ...MarketingArtifactType[]]);

registerTool({
  id: "marketing.save_artifact",
  name: "Guardar pieza de marketing",
  description: `Crea o versiona una pieza tipada de marketing (${marketingArtifactTypes.join(", ")}). summaryMarkdown y los campos de vista se completan solos.`,
  category: "marketing",
  risk: "write",
  input: z.object({
    type: typeEnum,
    title: z.string().trim().min(1).max(140),
    content: z.record(z.string(), z.unknown()),
    artifactId: z.string().uuid().optional(),
    note: z.string().max(300).optional()
  }),
  async handler(input, ctx) {
    return saved(input.type, await upsertMarketingArtifact(ctx, input), input.title);
  }
});

// --- Sprint ---------------------------------------------------------------------------

/** Hipótesis desde texto libre: líneas con viñeta o numeradas («Creemos que...»). */
export function parseHypotheses(text: string | undefined, objective: string) {
  const lines = (text ?? "").split(/\r?\n/).map((line) => line.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, "").trim())
    .filter((line) => line.length >= 12 && /cre[eé]mos|si |hip[oó]tesis|vamos a|probar/i.test(line));
  const fromText = lines.slice(0, 5).map((statement, index) => ({ id: `H${index + 1}`, statement: statement.slice(0, 600), metric: metricFor(statement), status: "propuesta" as const }));
  if (fromText.length) return fromText;
  return [
    { id: "H1", statement: `Creemos que un ángulo de beneficio concreto en Meta Ads baja el CPL para «${objective}»; lo sabremos si el CPL cae 15 % en 7 días.`, metric: "CPL", target: "-15 %", status: "propuesta" as const },
    { id: "H2", statement: "Creemos que llamar en menos de 60 s a cada lead nuevo sube la conversión a matrícula/venta; lo sabremos si la conversión sube 20 %.", metric: "Conversión", target: "+20 %", status: "propuesta" as const },
    { id: "H3", statement: "Creemos que un reel con testimonio real mejora el CTR frente a la pieza estática; lo sabremos si el CTR sube 25 %.", metric: "CTR", target: "+25 %", status: "propuesta" as const }
  ];
}

function metricFor(statement: string): string {
  const s = statement.toLowerCase();
  if (s.includes("cpl") || s.includes("costo por lead")) return "CPL";
  if (s.includes("ctr") || s.includes("clic")) return "CTR";
  if (s.includes("roas")) return "ROAS";
  if (s.includes("ltv") || s.includes("retención")) return "LTV";
  if (s.includes("60 s") || s.includes("speed")) return "Speed-to-Lead";
  return "Conversión";
}

const SPRINT_OWNERS: Record<string, string> = {
  CPL: "Media Buyer", CTR: "Creative Technologist", ROAS: "Growth Lead", LTV: "Ciclo de Vida", "Speed-to-Lead": "RevOps Lead", Conversión: "RevOps Lead"
};

registerTool({
  id: "marketing.sprint_board",
  name: "Tablero del sprint",
  description: "Crea o actualiza el tablero del sprint de 2 semanas: hipótesis (desde texto o por defecto), tareas por squad y fase actual.",
  category: "marketing",
  risk: "write",
  input: z.object({
    sprint: z.string().trim().min(1).max(80),
    objective: z.string().trim().min(1).max(500),
    startsOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    hypothesesText: z.string().max(20_000).optional(),
    phase: z.enum(["hipotesis", "generacion", "curaduria", "despliegue", "feedback", "retro", "cerrado"]).optional(),
    approveHypotheses: z.boolean().optional(),
    artifactId: z.string().uuid().optional()
  }),
  async handler(input, ctx) {
    const title = `Tablero · ${input.sprint}`;
    const current = input.artifactId
      ? await artifacts.getArtifact(ctx.db, ctx.actor, ctx.roomId, input.artifactId)
      : (await artifacts.listArtifacts(ctx.db, ctx.actor, ctx.roomId)).find((item) => item.type === "sprint_board" && item.title === title);
    const previous = current?.currentRevision?.content as Record<string, any> | undefined;
    const startsOn = input.startsOn ?? previous?.startsOn ?? today();
    let hypotheses = previous?.hypotheses ?? parseHypotheses(input.hypothesesText, input.objective);
    if (input.hypothesesText && previous) hypotheses = parseHypotheses(input.hypothesesText, input.objective);
    if (input.approveHypotheses) hypotheses = hypotheses.map((h: any) => ({ ...h, status: h.status === "propuesta" ? "aprobada" : h.status }));
    const tasks = previous?.tasks ?? hypotheses.flatMap((h: any, index: number) => [
      { id: `T${index * 2 + 1}`, title: `Generar assets y copy para ${h.id}`, owner: "Creative Technologist", hypothesisId: h.id, status: "todo", due: addDays(startsOn, 2) },
      { id: `T${index * 2 + 2}`, title: `Medir ${h.metric} de ${h.id}`, owner: SPRINT_OWNERS[h.metric] ?? "Growth Lead", hypothesisId: h.id, status: "todo", due: addDays(startsOn, 13) }
    ]);
    const result = await upsertMarketingArtifact(ctx, {
      type: "sprint_board",
      title,
      artifactId: current?.id,
      note: input.phase ? `Fase: ${input.phase}` : "Lunes de sprint: hipótesis",
      content: {
        sprint: input.sprint, objective: input.objective, startsOn, endsOn: addDays(startsOn, 13),
        phase: input.phase ?? previous?.phase ?? "hipotesis", hypotheses, tasks
      }
    });
    return saved("sprint_board", result, title);
  }
});

// --- Brief, creatividades, anuncios, calendario ---------------------------------------

registerTool({
  id: "marketing.campaign_brief",
  name: "Brief de campaña",
  description: "Arma o actualiza el brief de una campaña (objetivo, hipótesis, audiencias, oferta, canales, presupuesto y KPIs).",
  category: "marketing",
  risk: "write",
  input: z.object({
    campaign: z.string().trim().min(1).max(120),
    objective: z.string().trim().min(1).max(500),
    hypothesis: z.string().max(1000).optional(),
    audience: z.string().max(500).optional(),
    offer: z.string().max(500).optional(),
    keyMessage: z.string().max(500).optional(),
    channels: z.array(z.string()).max(11).optional(),
    budget: z.number().min(0).optional(),
    currency: z.string().length(3).default("USD"),
    cplTarget: z.number().min(0).optional(),
    notes: z.string().max(5000).optional()
  }),
  async handler(input, ctx) {
    const title = `Brief · ${input.campaign}`;
    const channels = (input.channels ?? ["meta", "google"]).filter((c) => (knownChannels as readonly string[]).includes(c));
    const result = await upsertMarketingArtifact(ctx, {
      type: "campaign_brief",
      title,
      content: {
        objective: input.objective,
        hypothesis: input.hypothesis,
        audience: input.audience ? [{ name: input.audience, pains: [] }] : [],
        offer: input.offer,
        keyMessage: input.keyMessage,
        channels,
        ...(input.budget !== undefined ? { budget: { total: input.budget, currency: input.currency } } : {}),
        kpis: [{ metric: "CPL", target: input.cplTarget ?? "a definir" }, { metric: "Speed-to-Lead", target: "< 60 s" }, { metric: "Conversión", target: "+20 %" }],
        mandatories: input.notes ? [input.notes.slice(0, 300)] : [],
        status: "in_review"
      }
    });
    return saved("campaign_brief", result, title);
  }
});

/** Variantes A/B/C desde el copy del agente: bloques separados por línea en blanco o «Variante X:». */
export function variantsFromCopy(copy: string | undefined, concept: string, count: number) {
  const blocks = (copy ?? "").split(/\n\s*\n|(?=variante\s+[a-e]\b)/i).map((block) => block.trim()).filter((block) => block.length > 10);
  const angles = ["Beneficio concreto", "Prueba social", "Urgencia honesta", "Objeción resuelta", "Historia"];
  return Array.from({ length: count }, (_v, index) => {
    const block = blocks[index]?.replace(/^variante\s+[a-e]\s*[:.-]?\s*/i, "") ?? "";
    const [first, ...rest] = block.split(/\n/);
    return {
      key: String.fromCharCode(65 + index),
      angle: angles[index % angles.length]!,
      headline: (first || `${concept} · ${angles[index % angles.length]}`).slice(0, 200),
      body: (rest.join(" ").trim() || block || `Variante ${String.fromCharCode(65 + index)} para «${concept}».`).slice(0, 2000),
      cta: index % 2 ? "Escribinos" : "Inscribite",
      formats: ["1080x1080", "1080x1920"] as const,
      images: [],
      status: "draft" as const
    };
  });
}

registerTool({
  id: "marketing.creative_variants",
  name: "Creatividades con variantes",
  description: "Arma la pieza de creatividades (variantes A/B, copy, CTA, formatos e imágenes de Drive) desde el copy y, si hay, la auditoría de marca.",
  category: "marketing",
  risk: "write",
  input: z.object({
    campaign: z.string().trim().min(1).max(120),
    concept: z.string().trim().min(1).max(500),
    copy: z.string().max(20_000).optional(),
    /** Copy reescrito tras la auditoría de marca; si viene con texto, reemplaza a copy. */
    rewrite: z.string().max(20_000).nullable().optional(),
    variants: z.number().int().min(1).max(5).default(2),
    images: z.array(z.object({ fileId: z.string(), name: z.string().optional() })).max(20).optional(),
    brandQa: z.object({ score: z.number(), passed: z.boolean(), issues: z.array(z.object({ message: z.string() }).loose()).default([]) }).loose().optional(),
    status: z.enum(["draft", "approved", "live"]).optional(),
    testMetric: z.string().max(60).default("CTR")
  }),
  async handler(input, ctx) {
    const title = `Creatividades · ${input.campaign}`;
    const copy = input.rewrite?.trim() ? input.rewrite : input.copy;
    const variants = variantsFromCopy(copy, input.concept, input.variants).map((variant, index) => ({
      ...variant,
      images: (input.images ?? []).filter((_img, i) => i % input.variants === index).filter((img) => img.fileId).map((img) => ({ fileId: img.fileId, name: img.name })),
      ...(input.brandQa ? { brandQa: { score: input.brandQa.score, passed: input.brandQa.passed, issues: input.brandQa.issues.map((issue) => issue.message.slice(0, 300)).slice(0, 20) } } : {}),
      status: input.status ?? variant.status
    }));
    const result = await upsertMarketingArtifact(ctx, {
      type: "creative", title, note: input.status ? `Estado: ${input.status}` : "Variantes generadas",
      content: { campaign: input.campaign, concept: input.concept, variants, test: { metric: input.testMetric, minSamplePerVariant: 1000 } }
    });
    return saved("creative", result, title);
  }
});

/** Prueba de dos proporciones (CTR o tasa de lead) entre la mejor variante y la segunda. */
export function abWinner(rows: Array<{ name: string; impressions: number; clicks: number; leads: number; spend: number }>, metric: "CTR" | "CPL") {
  const scored = rows.map((row) => ({
    ...row,
    value: metric === "CTR" ? (row.impressions ? row.clicks / row.impressions : 0) : (row.leads ? row.spend / row.leads : Number.POSITIVE_INFINITY)
  })).sort((a, b) => (metric === "CTR" ? b.value - a.value : a.value - b.value));
  const [best, second] = scored;
  if (!best || !second) return { winner: best?.name ?? null, confidence: 0, ranking: scored };
  const [n1, n2] = metric === "CTR" ? [best.impressions, second.impressions] : [best.clicks, second.clicks];
  const [x1, x2] = metric === "CTR" ? [best.clicks, second.clicks] : [best.leads, second.leads];
  const p = (x1 + x2) / Math.max(1, n1 + n2);
  const se = Math.sqrt(p * (1 - p) * (1 / Math.max(1, n1) + 1 / Math.max(1, n2)));
  const z = se ? Math.abs(x1 / Math.max(1, n1) - x2 / Math.max(1, n2)) / se : 0;
  const confidence = round(1 - Math.exp(-0.717 * z - 0.416 * z * z), 3);
  return { winner: best.name, confidence, ranking: scored.map(({ name, value }) => ({ name, value: Number.isFinite(value) ? round(value, 4) : null })) };
}

registerTool({
  id: "marketing.ab_winner",
  name: "Ganador del test A/B",
  description: "Elige la variante ganadora (CTR o CPL) con su nivel de confianza y marca ganadora y perdedoras en la pieza de creatividades.",
  category: "marketing",
  risk: "write",
  input: z.object({
    campaign: z.string().trim().min(1).max(120),
    metric: z.enum(["CTR", "CPL"]).default("CTR"),
    rows: z.array(z.object({ campaignName: z.string(), impressions: z.number(), clicks: z.number(), leads: z.number(), spend: z.number() }).loose()).min(1).max(10),
    minConfidence: z.number().min(0).max(1).default(0.9)
  }),
  async handler(input, ctx) {
    const result = abWinner(input.rows.map((row) => ({ ...row, name: row.campaignName })), input.metric);
    const decided = result.confidence >= input.minConfidence;
    const title = `Creatividades · ${input.campaign}`;
    const current = (await artifacts.listArtifacts(ctx.db, ctx.actor, ctx.roomId)).find((item) => item.type === "creative" && item.title === title);
    let updated: Awaited<ReturnType<typeof upsertMarketingArtifact>> | null = null;
    if (current?.currentRevision && decided) {
      const content = current.currentRevision.content as Record<string, any>;
      const winnerKey = String(result.winner ?? "").match(/\b([A-E])\b/)?.[1];
      updated = await upsertMarketingArtifact(ctx, {
        type: "creative", title, artifactId: current.id, note: `Ganadora: ${result.winner}`,
        content: {
          ...content,
          variants: (content.variants as Array<Record<string, unknown>>).map((variant) => ({ ...variant, status: variant.key === winnerKey ? "winner" : "loser" })),
          test: { ...(content.test ?? {}), metric: input.metric, winner: winnerKey, confidence: result.confidence }
        }
      });
    }
    return {
      data: { ...result, decided, artifactId: updated?.artifactId ?? current?.id ?? null },
      artifactId: updated?.artifactId ?? null,
      revisionId: updated?.revisionId ?? null,
      summary: decided ? `Ganó ${result.winner} por ${input.metric} (confianza ${(result.confidence * 100).toFixed(0)} %).` : `Sin ganador claro todavía (confianza ${(result.confidence * 100).toFixed(0)} %).`
    };
  }
});

const CHANNEL_WEIGHTS: Record<string, number> = { meta: 0.45, google: 0.35, linkedin: 0.1, openai: 0.05, tiktok: 0.05 };

registerTool({
  id: "marketing.ad_set_plan",
  name: "Plan de conjuntos de anuncios",
  description: "Reparte el presupuesto por canal y arma los conjuntos de anuncios (audiencias, variantes, puja) de una campaña.",
  category: "marketing",
  risk: "write",
  input: z.object({
    campaign: z.string().trim().min(1).max(120),
    totalBudget: z.number().positive().max(10_000_000),
    days: z.number().int().min(1).max(90).default(14),
    channels: z.array(z.enum(["meta", "google", "linkedin", "openai", "tiktok"])).min(1).max(5).default(["meta", "google"]),
    audience: z.string().max(500).default("Lookalike de leads convertidos + intereses afines"),
    countries: z.array(z.string().length(2)).max(30).default(["AR"]),
    variants: z.array(z.string().max(10)).max(10).default(["A", "B"]),
    currency: z.string().length(3).default("USD")
  }),
  async handler(input, ctx) {
    const title = `Plan de anuncios · ${input.campaign}`;
    const weightSum = input.channels.reduce((sum, c) => sum + (CHANNEL_WEIGHTS[c] ?? 0.1), 0);
    const adSets = input.channels.flatMap((channel) => {
      const share = (CHANNEL_WEIGHTS[channel] ?? 0.1) / weightSum;
      const daily = round((input.totalBudget * share) / input.days);
      const prospecting = { name: `${channel} · Prospección`, channel, objective: channel === "google" ? "Conversiones" : "Leads", dailyBudget: round(daily * 0.7), audience: { description: input.audience, geo: input.countries, interests: [] }, variants: input.variants, bidStrategy: "Menor costo", status: "draft" as const };
      const retargeting = { name: `${channel} · Retargeting`, channel, objective: "Leads", dailyBudget: round(daily * 0.3), audience: { description: "Visitantes 30 días + formularios abandonados", geo: input.countries, interests: [] }, variants: input.variants, bidStrategy: "Menor costo", status: "draft" as const };
      return [prospecting, retargeting];
    });
    const result = await upsertMarketingArtifact(ctx, {
      type: "ad_set_plan", title,
      content: { campaign: input.campaign, currency: input.currency, totalBudget: input.totalBudget, adSets, tracking: { utmCampaign: input.campaign.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 120), pixelEvents: ["Lead", "CompleteRegistration"] } }
    });
    return saved("ad_set_plan", result, title);
  }
});

const WEEKDAYS = [1, 2, 3, 4, 5];

registerTool({
  id: "marketing.content_calendar",
  name: "Calendario de contenidos",
  description: "Arma el calendario mensual por canal y pilar, repartiendo formatos y responsables en días hábiles.",
  category: "marketing",
  risk: "write",
  input: z.object({
    month: z.string().regex(/^\d{4}-\d{2}$/),
    channels: z.array(z.enum(["organic", "email", "seo", "meta", "linkedin", "whatsapp", "web"])).min(1).max(7).default(["organic", "email", "seo"]),
    pillars: z.array(z.string().max(120)).max(10).default(["Producto", "Testimonios", "Educativo"]),
    postsPerWeek: z.number().int().min(1).max(14).default(3),
    topicsText: z.string().max(20_000).optional()
  }),
  async handler(input, ctx) {
    const title = `Calendario · ${input.month}`;
    const [year, month] = input.month.split("-").map(Number) as [number, number];
    const days: string[] = [];
    for (let d = new Date(Date.UTC(year, month - 1, 1)); d.getUTCMonth() === month - 1; d = new Date(d.getTime() + 86_400_000)) {
      if (WEEKDAYS.includes(d.getUTCDay())) days.push(d.toISOString().slice(0, 10));
    }
    const per = Math.max(1, Math.round(5 / input.postsPerWeek));
    const topics = (input.topicsText ?? "").split(/\r?\n/).map((line) => line.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, "").trim()).filter((line) => line.length > 5);
    const formats: Record<string, string> = { organic: "Reel", email: "Newsletter", seo: "Artículo", meta: "Anuncio", linkedin: "Post", whatsapp: "Difusión", web: "Landing" };
    const owners: Record<string, string> = { organic: "RRSS & Embajadores", email: "Mailing", seo: "SEO/Blog", meta: "Meta Ads", linkedin: "LinkedIn Ads", google: "Google Ads", youtube: "YouTube Ads", whatsapp: "Ciclo de Vida", web: "Webmaster" };
    const entries = days.filter((_d, i) => i % per === 0).map((date, index) => {
      const channel = input.channels[index % input.channels.length]!;
      const pillar = input.pillars[index % input.pillars.length] ?? "General";
      return { date, channel, format: formats[channel] ?? "Post", topic: (topics[index] ?? `${pillar}: pieza ${index + 1}`).slice(0, 300), owner: owners[channel], status: "idea" as const, assetRefs: [] };
    });
    const result = await upsertMarketingArtifact(ctx, { type: "content_calendar", title, content: { month: input.month, pillars: input.pillars, entries } });
    return saved("content_calendar", result, title);
  }
});

// --- Llamadas y leads -----------------------------------------------------------------

const leadInput = z.object({
  id: z.number().int(),
  ref: z.string().max(80).optional(),
  name: z.string().max(200).default(""),
  email: z.string().max(200).nullable().optional(),
  phone: z.string().max(40).nullable().optional(),
  stage: z.string().max(80).optional(),
  optOut: z.boolean().optional()
}).loose();

export const normalizePhone = (phone: string) => phone.replace(/\D/g, "").replace(/^0+/, "");
export const maskPhone = (phone: string) => {
  const digits = phone.replace(/\D/g, "");
  return digits.length > 4 ? `+${digits.slice(0, Math.min(4, digits.length - 4))}${"•".repeat(Math.max(0, digits.length - 8))}${digits.slice(-4)}` : "••••";
};

registerTool({
  id: "leads.prepare_call_list",
  name: "Depurar lista de llamadas",
  description: "Deduplica leads por teléfono y correo, saca bajas y contactos sin teléfono y devuelve la lista para llamar con referencias (lead_ref) y una vista previa enmascarada.",
  category: "crm",
  risk: "write",
  input: z.object({
    leads: z.array(leadInput).max(20_000),
    maxContacts: z.number().int().min(1).max(5000).default(2000),
    campaign: z.string().max(140).optional()
  }),
  async handler(input, ctx) {
    const seenPhones = new Set<string>();
    const seenEmails = new Set<string>();
    const stats = { input: input.leads.length, duplicates: 0, optOut: 0, noPhone: 0, final: 0, truncated: 0 };
    const contacts: Array<{ ref: string; leadId: number; phone: string; name: string; variables: Record<string, string> }> = [];
    for (const lead of input.leads) {
      if (lead.optOut) {
        stats.optOut += 1;
        continue;
      }
      if (!lead.phone) {
        stats.noPhone += 1;
        continue;
      }
      const phone = normalizePhone(lead.phone);
      const email = lead.email?.toLowerCase().trim();
      if (seenPhones.has(phone) || (email && seenEmails.has(email))) {
        stats.duplicates += 1;
        continue;
      }
      seenPhones.add(phone);
      if (email) seenEmails.add(email);
      if (contacts.length >= input.maxContacts) {
        stats.truncated += 1;
        continue;
      }
      const ref = lead.ref ?? `lead_${lead.id}`;
      contacts.push({ ref, leadId: lead.id, phone: `+${phone}`, name: lead.name, variables: { ref, first_name: lead.name.split(" ")[0] ?? "", campaign: input.campaign ?? "" } });
    }
    stats.final = contacts.length;
    await rememberSensitiveNames(ctx.db, ctx.roomId, contacts.map((contact) => contact.name), "call_list", contacts.map((contact) => contact.phone));
    return {
      data: { contacts, stats, preview: contacts.slice(0, 5).map((contact) => ({ ref: contact.ref, phone: maskPhone(contact.phone) })) },
      summary: `Lista depurada: ${stats.final} contacto(s) de ${stats.input} (${stats.duplicates} duplicados, ${stats.optOut} bajas, ${stats.noPhone} sin teléfono).`
    };
  }
});

const windowSchema = z.object({ days: z.array(z.enum(["lun", "mar", "mie", "jue", "vie", "sab", "dom"])).min(1), from: z.string().regex(/^\d{2}:\d{2}$/), to: z.string().regex(/^\d{2}:\d{2}$/) });

registerTool({
  id: "marketing.call_campaign",
  name: "Campaña de llamadas",
  description: "Crea o actualiza la pieza de campaña de llamadas: origen de leads, ventanas horarias, guion y política de reintentos.",
  category: "marketing",
  risk: "write",
  input: z.object({
    name: z.string().trim().min(1).max(120),
    dateFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    dateTo: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    stages: z.array(z.string().max(80)).max(20).default([]),
    windows: z.array(windowSchema).max(14).default([{ days: ["lun", "mar", "mie", "jue", "vie"], from: "10:00", to: "13:00" }, { days: ["lun", "mar", "mie", "jue", "vie"], from: "16:00", to: "20:00" }]),
    timezone: z.string().max(60).default("America/Argentina/Buenos_Aires"),
    opening: z.string().max(1000).default("Hola, te llamo porque dejaste una consulta y quería saber si todavía te interesa."),
    goals: z.array(z.string().max(300)).max(10).default(["Reactivar el interés", "Agendar una asesoría", "Enviar el dossier por WhatsApp"]),
    maxAttempts: z.number().int().min(1).max(10).default(3),
    spacingHours: z.number().min(0).max(168).default(24),
    status: z.enum(["draft", "approved", "running", "finished", "cancelled"]).default("draft"),
    requireApproval: z.boolean().default(false),
    batchId: z.string().max(120).optional(),
    stats: z.object({ final: z.number().int() }).loose().optional()
  }),
  async handler(input, ctx) {
    const title = `Llamadas · ${input.name}`;
    const result = await upsertMarketingArtifact(ctx, {
      type: "call_campaign", title, note: `Estado: ${input.status}`,
      content: {
        source: { system: "odoo", dateFrom: input.dateFrom, dateTo: input.dateTo, stages: input.stages, ...(input.stats ? { filters: { contacts: input.stats.final } } : {}) },
        schedule: { timezone: input.timezone, windows: input.windows },
        script: { agent: "Retell", opening: input.opening, goals: input.goals, objections: [] },
        retryPolicy: { maxAttempts: input.maxAttempts, spacingHours: input.spacingHours, noAnswerOnly: true },
        status: input.status,
        requireApproval: input.requireApproval,
        ...(input.batchId ? { batchId: input.batchId } : {})
      }
    });
    return saved("call_campaign", result, title);
  }
});

export function callMetrics(calls: CallResult[]) {
  const count = (outcome: CallResult["outcome"]) => calls.filter((call) => call.outcome === outcome).length;
  const recovered = count("recovered");
  const talked = calls.filter((call) => call.outcome === "recovered" || call.outcome === "connected");
  const sentiment = { positive: 0, neutral: 0, negative: 0 };
  for (const call of calls) if (call.sentiment) sentiment[call.sentiment] += 1;
  return {
    calls: calls.length,
    connected: talked.length,
    recovered,
    voicemail: count("voicemail"),
    noAnswer: count("no_answer"),
    avgDurationSeconds: talked.length ? Math.round(talked.reduce((sum, call) => sum + call.durationSeconds, 0) / talked.length) : 0,
    recoveryRate: calls.length ? round(recovered / calls.length, 4) : 0,
    sentiment,
    recordings: calls.filter((call) => call.recordingUrl).length
  };
}

registerTool({
  id: "calls.analyze_results",
  name: "Analizar resultados de llamadas",
  description: "Analiza las llamadas (resultado, duración, sentimiento, grabaciones), actualiza la campaña con las métricas y prepara las actualizaciones del CRM.",
  category: "voice",
  risk: "write",
  input: z.object({
    name: z.string().trim().min(1).max(120),
    calls: z.array(z.object({
      callId: z.string(), ref: z.string(), outcome: z.enum(["recovered", "connected", "voicemail", "no_answer", "failed"]),
      durationSeconds: z.number().min(0), recordingUrl: z.string().nullable(), sentiment: z.enum(["positive", "neutral", "negative"]).nullable(),
      summary: z.string().default(""), status: z.string().optional(), transcript: z.string().optional()
    })).max(20_000),
    leads: z.number().int().min(0).optional(),
    recoveredStage: z.string().max(80).default("Recuperado")
  }),
  async handler(input, ctx) {
    const metrics = callMetrics(input.calls as CallResult[]);
    const title = `Llamadas · ${input.name}`;
    const current = (await artifacts.listArtifacts(ctx.db, ctx.actor, ctx.roomId)).find((item) => item.type === "call_campaign" && item.title === title);
    const base = (current?.currentRevision?.content ?? {
      source: { system: "odoo", stages: [] }, schedule: { timezone: "America/Argentina/Buenos_Aires", windows: [] },
      script: { opening: "—", goals: [], objections: [] }, retryPolicy: { maxAttempts: 1, spacingHours: 0, noAnswerOnly: true }
    }) as Record<string, unknown>;
    const result = await upsertMarketingArtifact(ctx, {
      type: "call_campaign", title, artifactId: current?.id, note: "Resultados y análisis post-llamada",
      content: { ...base, status: "finished", results: { leads: input.leads ?? metrics.calls, ...metrics } }
    });
    const crmUpdates = input.calls.flatMap((call) => {
      const leadId = Number(call.ref.replace(/^lead_/, ""));
      if (!Number.isInteger(leadId) || leadId <= 0) return [];
      if (call.outcome === "recovered") return [{ leadId, stage: input.recoveredStage, note: `Recuperado por campaña de voz «${input.name}»: ${call.summary}`.slice(0, 4000) }];
      if (call.outcome === "connected") return [{ leadId, note: `Llamada «${input.name}»: ${call.summary}`.slice(0, 4000) }];
      return [];
    });
    return {
      data: { metrics, crmUpdates, artifactId: result.artifactId, revisionId: result.revisionId },
      artifactId: result.artifactId,
      revisionId: result.revisionId,
      summary: `Campaña «${input.name}»: ${metrics.calls} llamadas, ${metrics.recovered} leads recuperados (${(metrics.recoveryRate * 100).toFixed(1)} %).`
    };
  }
});

// --- KPIs ---------------------------------------------------------------------------------

const totals = z.object({ spend: z.number().default(0), leads: z.number().default(0) }).loose();

registerTool({
  id: "marketing.kpi_report",
  name: "Informe de KPIs",
  description: "Calcula CPL, conversión, ROAS, LTV, Speed-to-Lead, ingresos por empleado y precisión emocional con lo que traen Meta, Google Ads, GA4 y el CRM, con alertas contra las metas.",
  category: "marketing",
  risk: "write",
  input: z.object({
    from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    meta: z.object({ totals }).loose().optional(),
    google: z.object({ totals }).loose().optional(),
    ga4: z.object({ totals: z.object({ conversions: z.number().default(0), revenue: z.number().default(0) }).loose() }).loose().optional(),
    conversions: z.number().int().min(0).optional(),
    revenue: z.number().min(0).optional(),
    ltv: z.number().min(0).optional(),
    speedToLeadSeconds: z.number().min(0).optional(),
    employees: z.number().int().min(1).optional(),
    sentiment: z.object({ positive: z.number(), neutral: z.number(), negative: z.number() }).optional(),
    cplTarget: z.number().min(0).optional(),
    roasTarget: z.number().min(0).default(2),
    currency: z.string().length(3).default("USD")
  }),
  async handler(input, ctx) {
    const metaTotals = input.meta?.totals ?? { spend: 0, leads: 0 };
    const googleTotals = input.google?.totals ?? { spend: 0, leads: 0 };
    const spend = round(Number(metaTotals.spend) + Number(googleTotals.spend));
    const leads = Math.round(Number(metaTotals.leads) + Number(googleTotals.leads));
    const conversions = input.conversions ?? Math.round(Number(input.ga4?.totals.conversions ?? 0));
    const revenue = input.revenue ?? Number(input.ga4?.totals.revenue ?? 0);
    const cpl = leads ? round(spend / leads) : undefined;
    const roas = spend ? round(revenue / spend) : undefined;
    const sentimentTotal = input.sentiment ? input.sentiment.positive + input.sentiment.neutral + input.sentiment.negative : 0;
    const kpis = {
      spend, leads, ...(cpl !== undefined ? { cpl } : {}), conversions,
      ...(leads ? { conversionRate: Math.min(1, round(conversions / leads, 4)) } : {}),
      revenue: round(revenue), ...(roas !== undefined ? { roas } : {}),
      ...(input.ltv !== undefined ? { ltv: input.ltv } : conversions ? { ltv: round(revenue / conversions) } : {}),
      ...(input.speedToLeadSeconds !== undefined ? { speedToLeadSeconds: input.speedToLeadSeconds } : {}),
      ...(input.employees ? { revenuePerEmployee: round(revenue / input.employees) } : {}),
      ...(sentimentTotal ? { emotionalAccuracy: round((input.sentiment!.positive + input.sentiment!.neutral * 0.5) / sentimentTotal, 4) } : {})
    };
    const alerts = [
      ...(input.cplTarget && cpl !== undefined && cpl > input.cplTarget ? [`CPL ${cpl} por encima de la meta (${input.cplTarget}).`] : []),
      ...(roas !== undefined && roas < input.roasTarget ? [`ROAS ${roas} por debajo de ${input.roasTarget}.`] : []),
      ...(input.speedToLeadSeconds !== undefined && input.speedToLeadSeconds > 60 ? [`Speed-to-Lead de ${input.speedToLeadSeconds} s: la meta es < 60 s.`] : [])
    ];
    const recommendations = [
      ...(alerts.some((a) => a.startsWith("CPL")) ? ["Mover presupuesto a la variante con menor CPL y pausar la peor después de 1.000 impresiones."] : []),
      ...(alerts.some((a) => a.startsWith("ROAS")) ? ["Revisar la calidad de lead con RevOps antes de escalar presupuesto."] : []),
      ...(alerts.some((a) => a.startsWith("Speed")) ? ["Revisar el disparo del webhook del formulario y la cola de llamadas."] : []),
      ...(!alerts.length ? ["Sostener la inversión y probar una variante nueva de creatividad."] : [])
    ];
    const byChannel = [
      ...(input.meta ? [{ channel: "meta" as const, spend: round(Number(metaTotals.spend)), leads: Math.round(Number(metaTotals.leads)), cpl: Number(metaTotals.leads) ? round(Number(metaTotals.spend) / Number(metaTotals.leads)) : null }] : []),
      ...(input.google ? [{ channel: "google" as const, spend: round(Number(googleTotals.spend)), leads: Math.round(Number(googleTotals.leads)), cpl: Number(googleTotals.leads) ? round(Number(googleTotals.spend) / Number(googleTotals.leads)) : null }] : [])
    ];
    const title = `KPIs · ${input.from} a ${input.to}`;
    const result = await upsertMarketingArtifact(ctx, {
      type: "kpi_report", title,
      content: { period: { from: input.from, to: input.to }, currency: input.currency, kpis, byChannel, alerts, recommendations }
    });
    return { ...saved("kpi_report", result, title), data: { kpis, alerts, recommendations, artifactId: result.artifactId } };
  }
});

registerTool({
  id: "marketing.speed_to_lead",
  name: "Medir Speed-to-Lead",
  description: "Calcula los segundos entre que entró el lead y la llamada, contra la meta de 60 s.",
  category: "marketing",
  risk: "read",
  input: z.object({ receivedAt: z.string().datetime(), calledAt: z.string().datetime(), targetSeconds: z.number().int().min(1).max(3600).default(60) }),
  async handler(input) {
    const seconds = Math.max(0, Math.round((Date.parse(input.calledAt) - Date.parse(input.receivedAt)) / 1000));
    const withinTarget = seconds <= input.targetSeconds;
    return { data: { seconds, withinTarget, targetSeconds: input.targetSeconds }, summary: `Speed-to-Lead: ${seconds} s (${withinTarget ? "dentro" : "fuera"} de la meta de ${input.targetSeconds} s).` };
  }
});
