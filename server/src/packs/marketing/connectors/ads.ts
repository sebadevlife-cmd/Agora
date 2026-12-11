import { z } from "zod";
import { registerTool } from "../../../modules/packs/index.ts";
import { httpJson, mockId, mockNote, period, recordMock, resolveConnector, seeded, str } from "./base.ts";

/**
 * Meta Marketing API (Graph v21) y Google Ads API (REST v17).
 * Secretos:
 *   meta.credentials       = { "accessToken": "...", "adAccountId": "act_123", "pageId": "opcional", "apiVersion": "v21.0" }
 *   google_ads.credentials = { "developerToken", "clientId", "clientSecret", "refreshToken", "customerId", "loginCustomerId?" }
 * Los borradores se crean siempre en PAUSED; activar es una tool aparte con aprobación.
 */

export const META_SECRET = "meta.credentials";
export const GOOGLE_ADS_SECRET = "google_ads.credentials";

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Usá AAAA-MM-DD.");

interface MetaCreds {
  accessToken: string;
  adAccountId: string;
  pageId: string | null;
  version: string;
}

const parseMeta = (raw: Record<string, unknown>): MetaCreds => {
  const account = str(raw.adAccountId, "adAccountId");
  return {
    accessToken: str(raw.accessToken, "accessToken"),
    adAccountId: account.startsWith("act_") ? account : `act_${account}`,
    pageId: typeof raw.pageId === "string" ? raw.pageId : null,
    version: typeof raw.apiVersion === "string" ? raw.apiVersion : "v21.0"
  };
};

const graph = (creds: MetaCreds, path: string, init: { method?: string; body?: Record<string, unknown>; query?: Record<string, string> } = {}) => {
  const url = new URL(`https://graph.facebook.com/${creds.version}/${path}`);
  for (const [key, value] of Object.entries(init.query ?? {})) url.searchParams.set(key, value);
  return httpJson<Record<string, unknown>>("Meta", url.toString(), {
    method: init.method,
    headers: { authorization: `Bearer ${creds.accessToken}` },
    body: init.body
  });
};

/** Métricas simuladas estables por campaña y período. */
function mockInsights(seed: string, campaigns: Array<{ id: string; name: string }>) {
  return campaigns.map((campaign) => {
    const rnd = seeded(`${seed}:${campaign.id}`);
    const spend = Math.round((300 + rnd() * 1700) * 100) / 100;
    const impressions = Math.round(spend * (80 + rnd() * 60));
    const clicks = Math.round(impressions * (0.008 + rnd() * 0.02));
    const leads = Math.max(1, Math.round(clicks * (0.06 + rnd() * 0.1)));
    return {
      campaignId: campaign.id, campaignName: campaign.name, spend, impressions, clicks, leads,
      ctr: Math.round((clicks / impressions) * 10_000) / 10_000,
      cpl: Math.round((spend / leads) * 100) / 100
    };
  });
}

const MOCK_META_CAMPAIGNS = [
  { id: "120200000000001", name: "Captación · Matrícula 2027 · Lookalike", status: "ACTIVE", objective: "OUTCOME_LEADS" },
  { id: "120200000000002", name: "Retargeting · Formulario abandonado", status: "ACTIVE", objective: "OUTCOME_LEADS" },
  { id: "120200000000003", name: "Marca · Reels testimonios", status: "PAUSED", objective: "OUTCOME_AWARENESS" }
];

registerTool({
  id: "meta.list_campaigns",
  name: "Listar campañas de Meta",
  description: "Lista las campañas de la cuenta publicitaria de Meta con su estado y objetivo.",
  category: "ads",
  risk: "read",
  secrets: [META_SECRET],
  input: z.object({ status: z.enum(["ACTIVE", "PAUSED", "ALL"]).default("ALL"), limit: z.number().int().min(1).max(200).default(50) }),
  async handler(input, ctx) {
    const mode = await resolveConnector(ctx, META_SECRET, parseMeta);
    let campaigns: Array<Record<string, unknown>>;
    if (mode.mode === "mock") {
      campaigns = MOCK_META_CAMPAIGNS.filter((c) => input.status === "ALL" || c.status === input.status).slice(0, input.limit);
    } else {
      const body = await graph(mode.creds, `${mode.creds.adAccountId}/campaigns`, {
        query: {
          fields: "id,name,status,effective_status,objective,daily_budget,lifetime_budget",
          limit: String(input.limit),
          ...(input.status === "ALL" ? {} : { effective_status: JSON.stringify([input.status]) })
        }
      });
      campaigns = Array.isArray(body.data) ? (body.data as Array<Record<string, unknown>>) : [];
    }
    return { data: { mode: mode.mode, campaigns, ...(mode.mode === "mock" ? { note: mockNote } : {}) }, summary: `Meta: ${campaigns.length} campaña(s).` };
  }
});

registerTool({
  id: "meta.get_insights",
  name: "Métricas de Meta Ads",
  description: "Trae gasto, impresiones, clics, leads, CTR y CPL por campaña para un período.",
  category: "ads",
  risk: "read",
  secrets: [META_SECRET],
  input: z.object({
    dateFrom: date.optional(),
    dateTo: date.optional(),
    campaignIds: z.array(z.string().max(40)).max(50).optional(),
    level: z.enum(["campaign", "ad"]).default("campaign"),
    /** Con level "ad" en modo simulado: nombres de las variantes a comparar. */
    adNames: z.array(z.string().max(140)).max(10).optional()
  }),
  async handler(input, ctx) {
    const mode = await resolveConnector(ctx, META_SECRET, parseMeta);
    const { from, to } = period(input);
    let rows: ReturnType<typeof mockInsights>;
    if (mode.mode === "mock") {
      const campaigns = input.level === "ad" && input.adNames?.length
        ? input.adNames.map((name, index) => ({ id: `ad_${index + 1}`, name }))
        : MOCK_META_CAMPAIGNS.filter((c) => !input.campaignIds || input.campaignIds.includes(c.id));
      rows = mockInsights(`meta:${ctx.actor.orgId}:${from}:${to}:${input.level}`, campaigns);
    } else {
      const body = await graph(mode.creds, `${mode.creds.adAccountId}/insights`, {
        query: {
          level: input.level,
          fields: input.level === "ad" ? "ad_id,ad_name,spend,impressions,clicks,ctr,actions" : "campaign_id,campaign_name,spend,impressions,clicks,ctr,actions",
          time_range: JSON.stringify({ since: from, until: to }),
          ...(input.campaignIds?.length ? { filtering: JSON.stringify([{ field: "campaign.id", operator: "IN", value: input.campaignIds }]) } : {}),
          limit: "200"
        }
      });
      const data = Array.isArray(body.data) ? (body.data as Array<Record<string, unknown>>) : [];
      rows = data.map((row) => {
        const actions = Array.isArray(row.actions) ? (row.actions as Array<{ action_type: string; value: string }>) : [];
        const leads = Number(actions.find((a) => a.action_type === "lead" || a.action_type === "onsite_conversion.lead_grouped")?.value ?? 0);
        const spend = Number(row.spend ?? 0);
        return {
          campaignId: String(row.ad_id ?? row.campaign_id), campaignName: String(row.ad_name ?? row.campaign_name), spend,
          impressions: Number(row.impressions ?? 0), clicks: Number(row.clicks ?? 0), leads,
          ctr: Number(row.ctr ?? 0) / 100, cpl: leads ? Math.round((spend / leads) * 100) / 100 : 0
        };
      });
    }
    const spend = rows.reduce((sum, row) => sum + row.spend, 0);
    const leads = rows.reduce((sum, row) => sum + row.leads, 0);
    const totals = { spend: Math.round(spend * 100) / 100, leads, cpl: leads ? Math.round((spend / leads) * 100) / 100 : null };
    return { data: { mode: mode.mode, period: { from, to }, level: input.level, rows, totals }, summary: `Meta: ${leads} leads, CPL ${totals.cpl ?? "—"} (${from} a ${to}).` };
  }
});

const adSetDraft = z.object({
  name: z.string().trim().min(1).max(140),
  dailyBudget: z.number().positive().max(1_000_000),
  optimizationGoal: z.string().max(60).default("LEAD_GENERATION"),
  targeting: z.object({
    countries: z.array(z.string().length(2)).min(1).max(30).default(["AR"]),
    ageMin: z.number().int().min(18).max(65).default(18),
    ageMax: z.number().int().min(18).max(65).default(65),
    interests: z.array(z.string().max(40)).max(30).default([])
  }).default({ countries: ["AR"], ageMin: 18, ageMax: 65, interests: [] }),
  creativeIds: z.array(z.string().max(40)).max(10).default([])
});

registerTool({
  id: "meta.create_campaign_draft",
  name: "Borrador de campaña en Meta",
  description: "Crea en Meta una campaña con sus conjuntos de anuncios, siempre en pausa (sin gasto). Publicar requiere meta.publish_campaign.",
  category: "ads",
  // Queda en PAUSED: no hay gasto ni exposición hasta publicar.
  risk: "external",
  defaultEnabled: true,
  defaultRequiresApproval: false,
  secrets: [META_SECRET],
  input: z.object({
    name: z.string().trim().min(1).max(140),
    objective: z.enum(["OUTCOME_LEADS", "OUTCOME_SALES", "OUTCOME_TRAFFIC", "OUTCOME_AWARENESS", "OUTCOME_ENGAGEMENT"]).default("OUTCOME_LEADS"),
    adSets: z.array(adSetDraft).min(1).max(10)
  }),
  async handler(input, ctx) {
    const mode = await resolveConnector(ctx, META_SECRET, parseMeta);
    if (mode.mode === "mock") {
      recordMock(ctx, "meta.create_campaign_draft", { name: input.name, adSets: input.adSets.length });
      const campaignId = mockId("meta_cmp", ctx.idempotencyKey);
      const adSets = input.adSets.map((set, index) => ({ id: mockId("meta_set", ctx.idempotencyKey, index), name: set.name, status: "PAUSED" }));
      return { data: { mode: "mock", campaignId, status: "PAUSED", adSets, note: mockNote }, summary: `Meta (simulado): borrador «${input.name}» en pausa.` };
    }
    const { creds } = mode;
    const campaign = await graph(creds, `${creds.adAccountId}/campaigns`, {
      method: "POST",
      body: { name: input.name, objective: input.objective, status: "PAUSED", special_ad_categories: [] }
    });
    const campaignId = String(campaign.id);
    const adSets = [];
    for (const set of input.adSets) {
      const created = await graph(creds, `${creds.adAccountId}/adsets`, {
        method: "POST",
        body: {
          name: set.name, campaign_id: campaignId, status: "PAUSED", billing_event: "IMPRESSIONS",
          optimization_goal: set.optimizationGoal, daily_budget: Math.round(set.dailyBudget * 100),
          bid_strategy: "LOWEST_COST_WITHOUT_CAP",
          targeting: { geo_locations: { countries: set.targeting.countries }, age_min: set.targeting.ageMin, age_max: set.targeting.ageMax },
          ...(creds.pageId ? { promoted_object: { page_id: creds.pageId } } : {})
        }
      });
      const ads = [];
      // TODO: crear adcreatives desde Drive (imagen + copy) cuando el renderizador de creatividades exporte assets.
      for (const creativeId of set.creativeIds) {
        const ad = await graph(creds, `${creds.adAccountId}/ads`, {
          method: "POST", body: { name: `${set.name} · ${creativeId}`, adset_id: created.id, creative: { creative_id: creativeId }, status: "PAUSED" }
        });
        ads.push(String(ad.id));
      }
      adSets.push({ id: String(created.id), name: set.name, status: "PAUSED", ads });
    }
    return { data: { mode: "live", campaignId, status: "PAUSED", adSets }, summary: `Meta: borrador «${input.name}» creado en pausa.` };
  }
});

registerTool({
  id: "meta.publish_campaign",
  name: "Publicar campaña en Meta",
  description: "Activa (ACTIVE) una campaña de Meta y sus conjuntos. Empieza a gastar presupuesto: requiere aprobación.",
  category: "ads",
  risk: "publish",
  defaultEnabled: true,
  secrets: [META_SECRET],
  input: z.object({ campaignId: z.string().trim().min(1).max(60), adSetIds: z.array(z.string().max(60)).max(20).default([]) }),
  async handler(input, ctx) {
    const mode = await resolveConnector(ctx, META_SECRET, parseMeta);
    if (mode.mode === "mock") {
      recordMock(ctx, "meta.publish_campaign", input);
      return { data: { mode: "mock", campaignId: input.campaignId, status: "ACTIVE", note: mockNote }, summary: `Meta (simulado): campaña ${input.campaignId} activa.` };
    }
    for (const id of input.adSetIds) await graph(mode.creds, id, { method: "POST", body: { status: "ACTIVE" } });
    await graph(mode.creds, input.campaignId, { method: "POST", body: { status: "ACTIVE" } });
    return { data: { mode: "live", campaignId: input.campaignId, status: "ACTIVE" }, summary: `Meta: campaña ${input.campaignId} activa.` };
  }
});

// --- Google Ads --------------------------------------------------------------------

interface GoogleCreds {
  developerToken: string;
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  customerId: string;
  loginCustomerId: string | null;
}

const parseGoogle = (raw: Record<string, unknown>): GoogleCreds => ({
  developerToken: str(raw.developerToken, "developerToken"),
  clientId: str(raw.clientId, "clientId"),
  clientSecret: str(raw.clientSecret, "clientSecret"),
  refreshToken: str(raw.refreshToken, "refreshToken"),
  customerId: str(raw.customerId, "customerId").replace(/-/g, ""),
  loginCustomerId: typeof raw.loginCustomerId === "string" ? raw.loginCustomerId.replace(/-/g, "") : null
});

const GOOGLE_ADS_API = "https://googleads.googleapis.com/v17";

async function googleHeaders(creds: GoogleCreds) {
  const token = await httpJson<{ access_token?: string }>("Google OAuth", "https://oauth2.googleapis.com/token", {
    body: { client_id: creds.clientId, client_secret: creds.clientSecret, refresh_token: creds.refreshToken, grant_type: "refresh_token" }
  });
  return {
    authorization: `Bearer ${token.access_token ?? ""}`,
    "developer-token": creds.developerToken,
    ...(creds.loginCustomerId ? { "login-customer-id": creds.loginCustomerId } : {})
  };
}

const MOCK_GOOGLE_CAMPAIGNS = [
  { id: "2100000001", name: "Search · Marca", status: "ENABLED" },
  { id: "2100000002", name: "Search · Genéricas carrera", status: "ENABLED" },
  { id: "2100000003", name: "Performance Max · Matrícula", status: "PAUSED" }
];

registerTool({
  id: "google_ads.report",
  name: "Reporte de Google Ads",
  description: "Costo, impresiones, clics y conversiones por campaña en un período (GAQL).",
  category: "ads",
  risk: "read",
  secrets: [GOOGLE_ADS_SECRET],
  input: z.object({ dateFrom: date.optional(), dateTo: date.optional() }),
  async handler(input, ctx) {
    const mode = await resolveConnector(ctx, GOOGLE_ADS_SECRET, parseGoogle);
    const { from, to } = period(input);
    let rows: Array<{ campaignId: string; campaignName: string; spend: number; impressions: number; clicks: number; leads: number; cpl: number }>;
    if (mode.mode === "mock") {
      rows = mockInsights(`google:${ctx.actor.orgId}:${from}:${to}`, MOCK_GOOGLE_CAMPAIGNS).map(({ ctr: _ctr, ...row }) => row);
    } else {
      const query = "SELECT campaign.id, campaign.name, metrics.cost_micros, metrics.impressions, metrics.clicks, metrics.conversions " +
        `FROM campaign WHERE segments.date BETWEEN '${from}' AND '${to}'`;
      const body = await httpJson<Array<{ results?: Array<Record<string, any>> }>>("Google Ads", `${GOOGLE_ADS_API}/customers/${mode.creds.customerId}/googleAds:searchStream`, {
        headers: await googleHeaders(mode.creds), body: { query }
      });
      rows = (Array.isArray(body) ? body : []).flatMap((chunk) => chunk.results ?? []).map((row) => {
        const spend = Number(row.metrics?.costMicros ?? 0) / 1_000_000;
        const leads = Math.round(Number(row.metrics?.conversions ?? 0));
        return {
          campaignId: String(row.campaign?.id), campaignName: String(row.campaign?.name), spend: Math.round(spend * 100) / 100,
          impressions: Number(row.metrics?.impressions ?? 0), clicks: Number(row.metrics?.clicks ?? 0), leads,
          cpl: leads ? Math.round((spend / leads) * 100) / 100 : 0
        };
      });
    }
    const spend = rows.reduce((sum, row) => sum + row.spend, 0);
    const leads = rows.reduce((sum, row) => sum + row.leads, 0);
    const totals = { spend: Math.round(spend * 100) / 100, leads, cpl: leads ? Math.round((spend / leads) * 100) / 100 : null };
    return { data: { mode: mode.mode, period: { from, to }, rows, totals }, summary: `Google Ads: ${leads} conversiones, CPL ${totals.cpl ?? "—"}.` };
  }
});

registerTool({
  id: "google_ads.create_campaign_draft",
  name: "Borrador de campaña en Google Ads",
  description: "Crea presupuesto y campaña de búsqueda en Google Ads en estado PAUSED (sin gasto).",
  category: "ads",
  risk: "external",
  defaultEnabled: true,
  defaultRequiresApproval: false,
  secrets: [GOOGLE_ADS_SECRET],
  input: z.object({
    name: z.string().trim().min(1).max(140),
    dailyBudget: z.number().positive().max(1_000_000),
    channel: z.enum(["SEARCH", "DISPLAY", "PERFORMANCE_MAX"]).default("SEARCH"),
    keywords: z.array(z.string().max(80)).max(200).default([])
  }),
  async handler(input, ctx) {
    const mode = await resolveConnector(ctx, GOOGLE_ADS_SECRET, parseGoogle);
    if (mode.mode === "mock") {
      recordMock(ctx, "google_ads.create_campaign_draft", { name: input.name });
      return { data: { mode: "mock", campaignResourceName: `customers/0/campaigns/${mockId("g", ctx.idempotencyKey)}`, status: "PAUSED", note: mockNote }, summary: `Google Ads (simulado): borrador «${input.name}» en pausa.` };
    }
    const headers = await googleHeaders(mode.creds);
    const base = `${GOOGLE_ADS_API}/customers/${mode.creds.customerId}`;
    const budget = await httpJson<{ results?: Array<{ resourceName: string }> }>("Google Ads", `${base}/campaignBudgets:mutate`, {
      headers, body: { operations: [{ create: { name: `${input.name} · presupuesto`, amountMicros: String(Math.round(input.dailyBudget * 1_000_000)), deliveryMethod: "STANDARD" } }] }
    });
    const campaign = await httpJson<{ results?: Array<{ resourceName: string }> }>("Google Ads", `${base}/campaigns:mutate`, {
      headers,
      body: { operations: [{ create: { name: input.name, status: "PAUSED", advertisingChannelType: input.channel, campaignBudget: budget.results?.[0]?.resourceName, manualCpc: {} } }] }
    });
    // TODO: grupos de anuncios y palabras clave (adGroups:mutate, adGroupCriteria:mutate) a partir de input.keywords.
    return { data: { mode: "live", campaignResourceName: campaign.results?.[0]?.resourceName ?? null, status: "PAUSED" }, summary: `Google Ads: borrador «${input.name}» en pausa.` };
  }
});

registerTool({
  id: "google_ads.publish_campaign",
  name: "Publicar campaña en Google Ads",
  description: "Habilita (ENABLED) una campaña de Google Ads. Empieza a gastar: requiere aprobación.",
  category: "ads",
  risk: "publish",
  defaultEnabled: true,
  secrets: [GOOGLE_ADS_SECRET],
  input: z.object({ campaignResourceName: z.string().regex(/^customers\/\d+\/campaigns\/[\w-]+$/) }),
  async handler(input, ctx) {
    const mode = await resolveConnector(ctx, GOOGLE_ADS_SECRET, parseGoogle);
    if (mode.mode === "mock") {
      recordMock(ctx, "google_ads.publish_campaign", input);
      return { data: { mode: "mock", campaignResourceName: input.campaignResourceName, status: "ENABLED", note: mockNote }, summary: "Google Ads (simulado): campaña habilitada." };
    }
    await httpJson("Google Ads", `${GOOGLE_ADS_API}/customers/${mode.creds.customerId}/campaigns:mutate`, {
      headers: await googleHeaders(mode.creds),
      body: { operations: [{ update: { resourceName: input.campaignResourceName, status: "ENABLED" }, updateMask: "status" }] }
    });
    return { data: { mode: "live", campaignResourceName: input.campaignResourceName, status: "ENABLED" }, summary: "Google Ads: campaña habilitada." };
  }
});

// --- OpenAI Ads ---------------------------------------------------------------------

export const OPENAI_ADS_SECRET = "openai_ads.credentials";

function parseOpenAiAds(raw: string): { apiKey: string; baseUrl: string; accountId?: string } {
  const trimmed = raw.trim();
  if (trimmed.startsWith("{")) {
    const obj = JSON.parse(trimmed) as Record<string, unknown>;
    const apiKey = String(obj.apiKey ?? obj.token ?? "");
    const baseUrl = String(obj.baseUrl ?? "https://api.openai.com/v1").replace(/\/+$/, "");
    const accountId = obj.accountId ? String(obj.accountId) : undefined;
    if (!apiKey) throw new Error("Falta apiKey en openai_ads.credentials.");
    return { apiKey, baseUrl, accountId };
  }
  return { apiKey: trimmed, baseUrl: "https://api.openai.com/v1" };
}

registerTool({
  id: "openai_ads.request",
  name: "OpenAI Ads: consultar API",
  description: "Realiza una consulta GET a la API de OpenAI Ads (campañas, cuentas, métricas, píxeles).",
  category: "marketing",
  risk: "read",
  secrets: [OPENAI_ADS_SECRET],
  input: z.object({
    path: z.string().trim().min(1).max(300).describe("Ruta relativa desde baseUrl, ej. /ads/accounts o /ads/campaigns")
  }),
  async handler(input, ctx) {
    const raw = await ctx.secret(OPENAI_ADS_SECRET);
    if (!raw) throw new Error("Falta la credencial openai_ads.credentials en Conectores.");
    const cfg = parseOpenAiAds(raw);
    const url = `${cfg.baseUrl}${input.path.startsWith("/") ? input.path : `/${input.path}`}`;
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${cfg.apiKey}`, Accept: "application/json" },
      signal: AbortSignal.timeout(12_000)
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) throw new Error(`OpenAI Ads devolvió ${res.status}: ${JSON.stringify(data).slice(0, 240)}`);
    return { data, summary: `OpenAI Ads GET ${input.path} OK.` };
  }
});

registerTool({
  id: "openai_ads.send_conversion",
  name: "OpenAI Ads: enviar conversión",
  description: "Envía un evento a la Conversions API de OpenAI Ads. Requiere aprobación humana.",
  category: "marketing",
  risk: "write",
  secrets: [OPENAI_ADS_SECRET],
  input: z.object({
    path: z.string().trim().min(1).max(300).default("/ads/conversions"),
    payload: z.record(z.string(), z.unknown())
  }),
  async handler(input, ctx) {
    const raw = await ctx.secret(OPENAI_ADS_SECRET);
    if (!raw) throw new Error("Falta la credencial openai_ads.credentials en Conectores.");
    const cfg = parseOpenAiAds(raw);
    const url = `${cfg.baseUrl}${input.path.startsWith("/") ? input.path : `/${input.path}`}`;
    const res = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${cfg.apiKey}`, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(input.payload),
      signal: AbortSignal.timeout(12_000)
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) throw new Error(`OpenAI Ads devolvió ${res.status}: ${JSON.stringify(data).slice(0, 240)}`);
    return { data, summary: `Evento enviado a OpenAI Ads (${input.path}).` };
  }
});
