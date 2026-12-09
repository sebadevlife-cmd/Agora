import { z } from "zod";
import { getDrive } from "../../../modules/drive/module.ts";
import { registerTool } from "../../../modules/packs/index.ts";
import { httpJson, httpsUrl, mockId, mockNote, period, recordMock, resolveConnector, seeded, str } from "./base.ts";

/**
 * Automatización y analítica: n8n, Google Analytics 4 e imágenes.
 * Secretos:
 *   n8n.credentials = { "baseUrl": "https://n8n.empresa.com", "apiKey": "...", "webhookBaseUrl": "https://n8n.empresa.com/webhook" }
 *   ga4.credentials = { "propertyId": "123456789", "accessToken": "..." }   (token OAuth con analytics.readonly)
 */

export const N8N_SECRET = "n8n.credentials";
export const GA4_SECRET = "ga4.credentials";

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Usá AAAA-MM-DD.");

// --- n8n --------------------------------------------------------------------------------

const parseN8n = (raw: Record<string, unknown>) => {
  const baseUrl = httpsUrl(raw.baseUrl, "baseUrl");
  return {
    baseUrl,
    apiKey: typeof raw.apiKey === "string" ? raw.apiKey : null,
    webhookBaseUrl: typeof raw.webhookBaseUrl === "string" ? httpsUrl(raw.webhookBaseUrl, "webhookBaseUrl") : `${baseUrl}/webhook`
  };
};

registerTool({
  id: "n8n.trigger_workflow",
  name: "Disparar un flujo de n8n",
  description: "Llama al webhook de un flujo de n8n (p. ej. conectar una landing con los bots de voz y WhatsApp). Ejecuta automatizaciones externas: requiere aprobación.",
  category: "automation",
  risk: "external",
  defaultEnabled: true,
  secrets: [N8N_SECRET],
  input: z.object({
    webhookPath: z.string().trim().regex(/^[\w-][\w/-]{0,199}$/, "Ruta del webhook de n8n (sin dominio)."),
    payload: z.record(z.string(), z.unknown()).default({}),
    test: z.boolean().default(false)
  }),
  async handler(input, ctx) {
    const mode = await resolveConnector(ctx, N8N_SECRET, parseN8n);
    if (mode.mode === "mock") {
      recordMock(ctx, "n8n.trigger_workflow", { webhookPath: input.webhookPath, keys: Object.keys(input.payload) });
      return { data: { mode: "mock", executionId: mockId("n8n", ctx.idempotencyKey), accepted: true, note: mockNote }, summary: `n8n (simulado): disparé «${input.webhookPath}».` };
    }
    const base = input.test ? mode.creds.webhookBaseUrl.replace(/\/webhook$/, "/webhook-test") : mode.creds.webhookBaseUrl;
    const body = await httpJson<Record<string, unknown> | null>("n8n", `${base}/${input.webhookPath}`, {
      headers: { "x-agora-idempotency-key": ctx.idempotencyKey },
      body: { ...input.payload, _agora: { roomId: ctx.roomId, idempotencyKey: ctx.idempotencyKey } }
    });
    return { data: { mode: "live", accepted: true, response: body }, summary: `n8n: disparé «${input.webhookPath}».` };
  }
});

registerTool({
  id: "n8n.monitor_executions",
  name: "Monitor de ejecuciones de n8n",
  description: "Lista las últimas ejecuciones de n8n (estado, flujo, inicio y fin) para monitorear automatizaciones.",
  category: "automation",
  risk: "read",
  secrets: [N8N_SECRET],
  input: z.object({ workflowId: z.string().max(60).optional(), status: z.enum(["success", "error", "waiting"]).optional(), limit: z.number().int().min(1).max(250).default(20) }),
  async handler(input, ctx) {
    const mode = await resolveConnector(ctx, N8N_SECRET, parseN8n);
    let executions: Array<Record<string, unknown>>;
    if (mode.mode === "mock") {
      const rnd = seeded(`n8n:${ctx.actor.orgId}`);
      executions = Array.from({ length: Math.min(input.limit, 5) }, (_v, i) => ({
        id: String(9000 - i), workflowId: input.workflowId ?? "landing-to-voice", status: input.status ?? (rnd() < 0.9 ? "success" : "error"),
        startedAt: new Date(Date.UTC(2026, 10, 27, 12, 0, 0) - i * 3_600_000).toISOString()
      }));
    } else {
      if (!mode.creds.apiKey) throw new Error("n8n: falta apiKey");
      const url = new URL(`${mode.creds.baseUrl}/api/v1/executions`);
      if (input.workflowId) url.searchParams.set("workflowId", input.workflowId);
      if (input.status) url.searchParams.set("status", input.status);
      url.searchParams.set("limit", String(input.limit));
      const body = await httpJson<{ data?: Array<Record<string, unknown>> }>("n8n", url.toString(), { headers: { "x-n8n-api-key": mode.creds.apiKey } });
      executions = body.data ?? [];
    }
    const errors = executions.filter((execution) => execution.status === "error").length;
    return { data: { mode: mode.mode, executions }, summary: `n8n: ${executions.length} ejecución(es), ${errors} con error.` };
  }
});

// --- GA4 --------------------------------------------------------------------------------

const parseGa4 = (raw: Record<string, unknown>) => ({ propertyId: str(raw.propertyId, "propertyId").replace(/^properties\//, ""), accessToken: str(raw.accessToken, "accessToken") });

registerTool({
  id: "ga4.run_report",
  name: "Reporte de Google Analytics 4",
  description: "Sesiones, usuarios, conversiones e ingresos por canal (GA4 Data API runReport).",
  category: "analytics",
  risk: "read",
  secrets: [GA4_SECRET],
  input: z.object({
    dateFrom: date.optional(),
    dateTo: date.optional(),
    dimensions: z.array(z.string().max(60)).max(5).default(["sessionDefaultChannelGroup"]),
    metrics: z.array(z.string().max(60)).max(10).default(["sessions", "totalUsers", "conversions", "totalRevenue"])
  }),
  async handler(input, ctx) {
    const mode = await resolveConnector(ctx, GA4_SECRET, parseGa4);
    const { from, to } = period(input);
    let rows: Array<Record<string, string | number>>;
    if (mode.mode === "mock") {
      const rnd = seeded(`ga4:${ctx.actor.orgId}:${from}:${to}`);
      rows = ["Paid Social", "Paid Search", "Organic Search", "Direct", "Email", "Referral"].map((channel) => {
        const sessions = Math.round(400 + rnd() * 6000);
        const conversions = Math.round(sessions * (0.01 + rnd() * 0.04));
        return { sessionDefaultChannelGroup: channel, sessions, totalUsers: Math.round(sessions * 0.8), conversions, totalRevenue: Math.round(conversions * (90 + rnd() * 200)) };
      });
    } else {
      const body = await httpJson<{ dimensionHeaders?: Array<{ name: string }>; metricHeaders?: Array<{ name: string }>; rows?: Array<{ dimensionValues: Array<{ value: string }>; metricValues: Array<{ value: string }> }> }>(
        "GA4", `https://analyticsdata.googleapis.com/v1beta/properties/${mode.creds.propertyId}:runReport`, {
          headers: { authorization: `Bearer ${mode.creds.accessToken}` },
          body: { dateRanges: [{ startDate: from, endDate: to }], dimensions: input.dimensions.map((name) => ({ name })), metrics: input.metrics.map((name) => ({ name })) }
        }
      );
      const dims = body.dimensionHeaders?.map((h) => h.name) ?? input.dimensions;
      const mets = body.metricHeaders?.map((h) => h.name) ?? input.metrics;
      rows = (body.rows ?? []).map((row) => ({
        ...Object.fromEntries(dims.map((name, i) => [name, row.dimensionValues[i]?.value ?? ""])),
        ...Object.fromEntries(mets.map((name, i) => [name, Number(row.metricValues[i]?.value ?? 0)]))
      }));
    }
    const sum = (metric: string) => rows.reduce((total, row) => total + (Number(row[metric]) || 0), 0);
    const totals = { sessions: sum("sessions"), conversions: sum("conversions"), revenue: sum("totalRevenue") };
    return { data: { mode: mode.mode, period: { from, to }, rows, totals }, summary: `GA4: ${totals.sessions} sesiones, ${totals.conversions} conversiones.` };
  }
});

// --- Imágenes ---------------------------------------------------------------------------

const sizes = { "1080x1080": [1080, 1080], "1080x1350": [1080, 1350], "1080x1920": [1080, 1920], "1200x628": [1200, 628], "1920x1080": [1920, 1080] } as const;
const escapeXml = (text: string) => text.replace(/[<>&"']/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" })[c]!);

/**
 * TODO(imagenes): la capa de proveedores de modelos todavía no expone generación de imágenes.
 * Mientras tanto se guarda en Drive un boceto SVG (formato, prompt y paleta) que el equipo de
 * diseño reemplaza; la firma de la tool no cambia cuando llegue el proveedor real.
 */
registerTool({
  id: "images.generate",
  name: "Generar imagen (boceto)",
  description: "Genera bocetos de imagen para una creatividad y los guarda en Drive. Hoy produce un boceto SVG con el prompt (sin proveedor de imágenes).",
  category: "creative",
  risk: "external",
  defaultEnabled: true,
  defaultRequiresApproval: false,
  input: z.object({
    prompt: z.string().trim().min(3).max(2000),
    size: z.enum(Object.keys(sizes) as [keyof typeof sizes, ...Array<keyof typeof sizes>]).default("1080x1080"),
    variants: z.number().int().min(1).max(4).default(1),
    color: z.string().regex(/^#[\da-f]{6}$/i).default("#304CCA"),
    folder: z.string().max(200).default("marketing/creatividades")
  }),
  async handler(input, ctx) {
    const [width, height] = sizes[input.size];
    const drive = getDrive();
    const files: Array<{ fileId: string; name: string; placeholder: true }> = [];
    for (let index = 0; index < input.variants; index += 1) {
      const label = String.fromCharCode(65 + index);
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">` +
        `<rect width="100%" height="100%" fill="${input.color}"/>` +
        `<text x="50%" y="45%" fill="#FFFEF6" font-family="sans-serif" font-size="${Math.round(width / 18)}" text-anchor="middle">Boceto ${label} · ${input.size}</text>` +
        `<text x="50%" y="55%" fill="#FFFEF6" font-family="sans-serif" font-size="${Math.round(width / 40)}" text-anchor="middle">${escapeXml(input.prompt.slice(0, 90))}</text></svg>`;
      const name = `boceto-${mockId("img", ctx.idempotencyKey, index).slice(4, 12)}-${label}-${input.size}.svg`;
      if (!drive) {
        files.push({ fileId: "", name, placeholder: true });
        continue;
      }
      const file = await drive.saveBuffer(ctx.actor, ctx.roomId, { name, mime: "image/svg+xml", folder: input.folder }, Buffer.from(svg));
      files.push({ fileId: file.id, name: file.name, placeholder: true });
    }
    return { data: { provider: "placeholder", files, note: "Boceto SVG: falta conectar un proveedor de imágenes." }, summary: `Guardé ${files.length} boceto(s) ${input.size} en Drive.` };
  }
});
