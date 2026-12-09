import type { MarketingArtifactType } from "./artifacts.ts";

/**
 * Arma `summaryMarkdown` y los campos genéricos (name, headline, subtitle, points) a partir
 * del contenido estructurado, para que la interfaz actual muestre algo legible.
 */

type Content = Record<string, any>;
const pct = (value: unknown) => (typeof value === "number" ? `${(value * 100).toFixed(1).replace(".", ",")} %` : "—");
const num = (value: unknown, digits = 0) => (typeof value === "number" ? value.toLocaleString("es-AR", { maximumFractionDigits: digits }) : "—");
const list = (items: unknown, map: (item: any) => string) => (Array.isArray(items) ? items.map(map) : []);

function describe(type: MarketingArtifactType, c: Content): { title: string; subtitle: string; points: string[]; md: string[] } {
  switch (type) {
    case "campaign_brief": {
      const points = [
        `Objetivo: ${c.objective}`,
        ...(c.hypothesis ? [`Hipótesis: ${c.hypothesis}`] : []),
        ...(c.keyMessage ? [`Mensaje: ${c.keyMessage}`] : []),
        ...list(c.audience, (a) => `Audiencia: ${a.name}${a.insight ? ` — ${a.insight}` : ""}`),
        ...(c.channels?.length ? [`Canales: ${c.channels.join(", ")}`] : []),
        ...(c.budget ? [`Presupuesto: ${num(c.budget.total)} ${c.budget.currency}`] : []),
        ...list(c.kpis, (k) => `KPI: ${k.metric} → ${k.target}`)
      ];
      return { title: c.name ?? "Brief de campaña", subtitle: c.offer ?? c.objective, points, md: points.map((p) => `- ${p}`) };
    }
    case "creative": {
      const points = list(c.variants, (v) => `${v.key} · ${v.angle}: «${v.headline}» — ${v.cta}${v.brandQa ? ` (QA ${v.brandQa.score})` : ""}`);
      return { title: c.name ?? `Creatividades · ${c.campaign ?? ""}`.trim(), subtitle: c.concept, points, md: [`**Concepto:** ${c.concept}`, "", ...points.map((p) => `- ${p}`)] };
    }
    case "content_calendar": {
      const points = list(c.entries, (e) => `${e.date} · ${e.channel} · ${e.format}: ${e.topic}${e.owner ? ` (${e.owner})` : ""}`);
      return { title: c.name ?? `Calendario ${c.month}`, subtitle: c.pillars?.length ? `Pilares: ${c.pillars.join(", ")}` : `Mes ${c.month}`, points, md: points.slice(0, 60).map((p) => `- ${p}`) };
    }
    case "sprint_board": {
      const hyps = list(c.hypotheses, (h) => `[${h.status}] ${h.statement} (métrica: ${h.metric}${h.target ? `, meta ${h.target}` : ""})`);
      const tasks = list(c.tasks, (t) => `${t.status === "done" ? "✔" : "·"} ${t.title} — ${t.owner}`);
      return {
        title: c.name ?? c.sprint,
        subtitle: `${c.objective} · fase: ${c.phase}`,
        points: [...hyps, ...tasks],
        md: [`**Objetivo:** ${c.objective}`, `**Fase:** ${c.phase}`, "", "### Hipótesis", ...hyps.map((h) => `- ${h}`), "", "### Tareas", ...tasks.map((t) => `- ${t}`)]
      };
    }
    case "ad_set_plan": {
      const points = list(c.adSets, (s) => `${s.channel} · ${s.name}: ${num(s.dailyBudget, 2)} ${c.currency}/día — ${s.audience?.description ?? ""}`);
      return { title: c.name ?? `Plan de anuncios · ${c.campaign}`, subtitle: `Presupuesto total ${num(c.totalBudget)} ${c.currency}`, points, md: points.map((p) => `- ${p}`) };
    }
    case "reel_script": {
      const points = list(c.scenes, (s) => `${s.start}–${s.end} s · ${s.visual}${s.voiceOver ? ` · VO: ${s.voiceOver}` : ""}`);
      return { title: c.name ?? "Guion de reel", subtitle: `Gancho: ${c.hook} · ${c.durationSeconds} s · ${c.aspect}`, points, md: points.map((p) => `- ${p}`) };
    }
    case "call_campaign": {
      const r = c.results;
      const points = [
        `Origen: ${c.source?.system} ${c.source?.dateFrom ?? ""}–${c.source?.dateTo ?? ""} · etapas ${(c.source?.stages ?? []).join(", ") || "todas"}`,
        `Ventanas: ${list(c.schedule?.windows, (w) => `${w.days.join("/")} ${w.from}–${w.to}`).join("; ") || "a definir"} (${c.schedule?.timezone})`,
        `Reintentos: hasta ${c.retryPolicy?.maxAttempts} cada ${c.retryPolicy?.spacingHours} h`,
        ...(r ? [
          `Llamadas: ${num(r.calls)} · conectadas ${num(r.connected)} · recuperados ${num(r.recovered)} (${pct(r.recoveryRate)})`,
          ...(r.sentiment ? [`Sentimiento: +${r.sentiment.positive} / =${r.sentiment.neutral} / −${r.sentiment.negative}`] : []),
          ...(r.avgDurationSeconds ? [`Duración media: ${num(r.avgDurationSeconds)} s`] : [])
        ] : [])
      ];
      return { title: c.name ?? "Campaña de llamadas", subtitle: `Estado: ${c.status}`, points, md: points.map((p) => `- ${p}`) };
    }
    case "kpi_report": {
      const k = c.kpis ?? {};
      const points = [
        `Gasto ${num(k.spend, 2)} ${c.currency} · leads ${num(k.leads)} · CPL ${num(k.cpl, 2)}`,
        `Conversión ${pct(k.conversionRate)} · ROAS ${num(k.roas, 2)} · LTV ${num(k.ltv, 2)}`,
        ...(k.speedToLeadSeconds !== undefined ? [`Speed-to-Lead: ${num(k.speedToLeadSeconds)} s (meta < 60 s)`] : []),
        ...(k.emotionalAccuracy !== undefined ? [`Precisión emocional: ${pct(k.emotionalAccuracy)}`] : []),
        ...list(c.alerts, (a) => `⚠ ${a}`),
        ...list(c.recommendations, (r) => `→ ${r}`)
      ];
      return { title: c.name ?? `KPIs ${c.period?.from} – ${c.period?.to}`, subtitle: `Período ${c.period?.from} – ${c.period?.to}`, points, md: points.map((p) => `- ${p}`) };
    }
  }
}

export function withPresentation(type: MarketingArtifactType, content: Content): Content {
  const view = describe(type, content);
  return {
    ...content,
    name: String(content.name ?? view.title).slice(0, 140),
    headline: String(content.headline ?? view.title).slice(0, 240),
    subtitle: String(content.subtitle ?? view.subtitle ?? "").slice(0, 1000),
    points: view.points.slice(0, 200).map((point) => point.slice(0, 1000)),
    summaryMarkdown: `## ${view.title}\n\n${view.md.join("\n")}`.slice(0, 20_000)
  };
}
