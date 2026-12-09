import { z } from "zod";
import { badRequest } from "../../lib/errors.ts";
import { findPeople, personKey } from "../../lib/people.ts";
import type { Principal } from "../../lib/principal.ts";
import { registerTool, type ToolContext } from "../../modules/packs/index.ts";
import { addDays, bullets, currency, formatMoney, isoDate, md, round, table, today } from "../_shared/content.ts";
import { findArtifact, onBehalfOf, registerConnectorTool, saveArtifact, savedOutput } from "../_shared/tools.ts";
import type { approvalTiers } from "./artifacts.ts";

const period = z.string().regex(/^\d{4}-\d{2}$/, "Usá AAAA-MM.");

// --- Cierre mensual -------------------------------------------------------------------

/** Mayor simulado (presupuesto vs. real) hasta que llegue el conector contable. */
export const MOCK_LEDGER = [
  { account: "Ventas de suscripciones", category: "ingreso" as const, budget: 48000, actual: 45200 },
  { account: "Servicios profesionales", category: "ingreso" as const, budget: 12000, actual: 14100 },
  { account: "Nómina", category: "gasto" as const, budget: 31000, actual: 31350 },
  { account: "Alquiler y oficina", category: "gasto" as const, budget: 3200, actual: 3200 },
  { account: "Software y SaaS", category: "gasto" as const, budget: 2400, actual: 3150 },
  { account: "Medios pagos", category: "gasto" as const, budget: 6000, actual: 7400 },
  { account: "Colaboradores externos", category: "gasto" as const, budget: 4500, actual: 3900 },
  { account: "Viajes", category: "gasto" as const, budget: 1200, actual: 640 }
];

const ledgerLine = z.object({ account: z.string().trim().min(1).max(120), category: z.enum(["ingreso", "gasto"]), budget: z.number(), actual: z.number() });

export function varianceAnalysis(lines: Array<z.infer<typeof ledgerLine>>, thresholdPct: number) {
  const analysed = lines.map((line) => {
    const variance = round(line.actual - line.budget);
    const variancePct = line.budget ? round((variance / Math.abs(line.budget)) * 100, 1) : line.actual ? 100 : 0;
    const unfavourable = line.category === "ingreso" ? variance < 0 : variance > 0;
    return { ...line, variance, variancePct, flagged: Math.abs(variancePct) > thresholdPct, unfavourable };
  });
  const sum = (category: "ingreso" | "gasto", key: "budget" | "actual") =>
    analysed.filter((line) => line.category === category).reduce((acc, line) => acc + line[key], 0);
  const totals = {
    income: round(sum("ingreso", "actual")),
    expenses: round(sum("gasto", "actual")),
    result: round(sum("ingreso", "actual") - sum("gasto", "actual")),
    budgetResult: round(sum("ingreso", "budget") - sum("gasto", "budget"))
  };
  return { lines: analysed, totals };
}

registerTool({
  id: "finance.monthly_close",
  name: "Cierre mensual",
  description: "Cruza presupuesto y real del mes, calcula desvíos por cuenta y marca los que superan el umbral de la sala.",
  category: "finanzas",
  risk: "write",
  input: z.object({
    period,
    currency: currency.default("EUR"),
    varianceThresholdPct: z.number().min(0).max(100).default(5),
    lines: z.array(ledgerLine).max(200).optional()
  }),
  async handler(input, ctx) {
    const { lines, totals } = varianceAnalysis(input.lines ?? MOCK_LEDGER, input.varianceThresholdPct);
    const flagged = lines.filter((line) => line.flagged);
    const summaryMarkdown = md(
      `## Cierre ${input.period}`,
      `Resultado real: **${formatMoney(totals.result, input.currency)}** (presupuesto ${formatMoney(totals.budgetResult, input.currency)}).`,
      table(["Cuenta", "Presupuesto", "Real", "Desvío", "%"], lines.map((line) => [
        line.account, formatMoney(line.budget, input.currency), formatMoney(line.actual, input.currency),
        formatMoney(line.variance, input.currency), `${line.variancePct} %${line.flagged ? (line.unfavourable ? " ⚠" : " ✓") : ""}`
      ])),
      flagged.length
        ? `### Desvíos sobre ${input.varianceThresholdPct} % para explicar\n${bullets(flagged.map((line) => `${line.account}: ${line.variancePct} % (${line.unfavourable ? "desfavorable" : "favorable"})`))}`
        : "Sin desvíos sobre el umbral."
    );
    const saved = await saveArtifact(ctx, {
      type: "budget", title: `Presupuesto vs. real ${input.period}`, note: "Cierre mensual",
      content: {
        period: input.period, currency: input.currency, varianceThresholdPct: input.varianceThresholdPct,
        lines: lines.map(({ unfavourable: _unfavourable, ...line }) => line), totals, status: "in_review", summaryMarkdown
      }
    });
    return savedOutput(saved, {
      period: input.period, totals, flaggedCount: flagged.length, flagged: flagged.map((line) => line.account), markdown: summaryMarkdown
    }, `Cierre ${input.period}: ${flagged.length} desvíos sobre ${input.varianceThresholdPct} %.`);
  }
});

registerTool({
  id: "finance.close_period",
  name: "Cerrar período",
  description: "Marca como cerrado el presupuesto vs. real del período, una vez aprobado.",
  category: "finanzas",
  risk: "write",
  input: z.object({ artifactId: z.string().uuid(), note: z.string().max(2000).optional() }),
  async handler(input, ctx) {
    const budget = await findArtifact(ctx, "budget", input.artifactId);
    if (!budget?.currentRevision) throw badRequest("no_budget", "No encontramos el cierre a confirmar.");
    const content = budget.currentRevision.content as Record<string, unknown>;
    const summaryMarkdown = md(String(content.summaryMarkdown ?? ""), `**Cerrado el ${today()}.**${input.note ? ` ${input.note}` : ""}`);
    const saved = await saveArtifact(ctx, {
      type: "budget", title: budget.title, artifactId: budget.id, note: "Período cerrado", content: { ...content, status: "closed", summaryMarkdown }
    });
    return savedOutput(saved, { status: "closed" }, `Cerré ${budget.title}.`);
  }
});

// --- Caja ---------------------------------------------------------------------------------

const recurring = z.object({
  label: z.string().trim().min(1).max(120),
  amount: z.number().min(0),
  direction: z.enum(["in", "out"]),
  everyWeeks: z.number().int().min(1).max(52).default(4),
  firstWeek: z.number().int().min(1).max(52).default(1)
});

export const MOCK_CASH_ITEMS: Array<z.input<typeof recurring>> = [
  { label: "Cobros de suscripciones", amount: 11500, direction: "in", everyWeeks: 1 },
  { label: "Servicios profesionales", amount: 6800, direction: "in", everyWeeks: 4, firstWeek: 2 },
  { label: "Nómina", amount: 31350, direction: "out", everyWeeks: 4, firstWeek: 4 },
  { label: "Proveedores y SaaS", amount: 3600, direction: "out", everyWeeks: 2 },
  { label: "Alquiler", amount: 3200, direction: "out", everyWeeks: 4, firstWeek: 1 },
  { label: "IVA trimestral", amount: 14000, direction: "out", everyWeeks: 13, firstWeek: 7 }
];

registerTool({
  id: "finance.cashflow_forecast",
  name: "Previsión de caja",
  description: "Proyecta la caja semana a semana (método directo, 13 semanas por defecto) y avisa cuando el saldo cae bajo la caja mínima.",
  category: "finanzas",
  risk: "write",
  input: z.object({
    startDate: isoDate.optional(),
    openingBalance: z.number().default(60000),
    minCash: z.number().min(0).default(20000),
    weeks: z.number().int().min(1).max(53).default(13),
    currency: currency.default("EUR"),
    items: z.array(recurring).max(100).optional()
  }),
  async handler(input, ctx) {
    const items = (input.items ?? MOCK_CASH_ITEMS.map((item) => recurring.parse(item)));
    const start = input.startDate ?? today();
    let balance = input.openingBalance;
    const weeks = Array.from({ length: input.weeks }, (_, index) => {
      const week = index + 1;
      const due = items.filter((item) => week >= item.firstWeek && (week - item.firstWeek) % item.everyWeeks === 0);
      const inflows = due.filter((item) => item.direction === "in").reduce((sum, item) => sum + item.amount, 0);
      const outflows = due.filter((item) => item.direction === "out").reduce((sum, item) => sum + item.amount, 0);
      balance = round(balance + inflows - outflows);
      return { week, start: addDays(start, index * 7), inflows: round(inflows), outflows: round(outflows), net: round(inflows - outflows), closing: balance };
    });
    const alerts = weeks.filter((week) => week.closing < input.minCash)
      .map((week) => `Semana ${week.week} (${week.start}): saldo ${formatMoney(week.closing, input.currency)}, bajo la caja mínima de ${formatMoney(input.minCash, input.currency)}.`);
    const lowest = weeks.reduce((min, week) => (week.closing < min.closing ? week : min), weeks[0]!);
    const summaryMarkdown = md(
      `## Previsión de caja — ${input.weeks} semanas desde ${start}`,
      `Saldo inicial ${formatMoney(input.openingBalance, input.currency)} · mínimo proyectado ${formatMoney(lowest.closing, input.currency)} (semana ${lowest.week}).`,
      table(["Semana", "Desde", "Entradas", "Salidas", "Saldo"], weeks.map((week) => [week.week, week.start, formatMoney(week.inflows, input.currency), formatMoney(week.outflows, input.currency), formatMoney(week.closing, input.currency)])),
      alerts.length ? `### Alertas\n${bullets(alerts)}` : "Sin semanas bajo la caja mínima."
    );
    const saved = await saveArtifact(ctx, {
      type: "cashflow_forecast", title: `Caja ${input.weeks} semanas desde ${start}`, note: "Previsión de caja",
      content: {
        currency: input.currency, startDate: start, openingBalance: input.openingBalance, minCash: input.minCash, weeks,
        assumptions: items.map((item) => `${item.label}: ${formatMoney(item.amount, input.currency)} ${item.direction === "in" ? "de entrada" : "de salida"} cada ${item.everyWeeks} semana(s).`),
        alerts, summaryMarkdown
      }
    });
    return savedOutput(saved, { lowest: lowest.closing, alertCount: alerts.length, alerts, markdown: summaryMarkdown }, `Caja proyectada: ${alerts.length} semanas bajo el mínimo.`);
  }
});

// --- Facturación -------------------------------------------------------------------------

const billable = z.object({
  customer: z.string().trim().min(1).max(200),
  customerTaxId: z.string().max(30).optional(),
  description: z.string().trim().min(1).max(300),
  quantity: z.number().min(0).default(1),
  unitPrice: z.number()
});

export const MOCK_BILLABLES: Array<z.input<typeof billable>> = [
  { customer: "Nordika Retail SL", customerTaxId: "B12345678", description: "Suscripción Ágora Equipo (mensual)", quantity: 1, unitPrice: 1490 },
  { customer: "Nordika Retail SL", customerTaxId: "B12345678", description: "Horas de implantación", quantity: 6, unitPrice: 85 },
  { customer: "Estudio Pampa", description: "Suscripción Ágora Inicio (mensual)", quantity: 1, unitPrice: 390 },
  { customer: "Tecnova", customerTaxId: "TEC010203AB1", description: "Suscripción Ágora Equipo (mensual)", quantity: 1, unitPrice: 1490 }
];

registerTool({
  id: "billing.prepare_invoices",
  name: "Preparar lote de facturas",
  description: "Agrupa lo facturable del período por cliente y arma el lote de facturas en borrador (numeración, impuestos y vencimientos). No envía nada.",
  category: "finanzas",
  risk: "write",
  input: z.object({
    period,
    currency: currency.default("EUR"),
    taxRate: z.number().min(0).max(100).default(21),
    dueDays: z.number().int().min(0).max(180).default(30),
    series: z.string().regex(/^[A-Z0-9-]{1,10}$/).default("F"),
    issueDate: isoDate.optional(),
    billables: z.array(billable).max(1000).optional()
  }),
  async handler(input, ctx) {
    const rows = input.billables ?? MOCK_BILLABLES.map((item) => billable.parse(item));
    const issueDate = input.issueDate ?? today();
    const customers = [...new Set(rows.map((row) => row.customer))];
    const invoices = customers.map((customer, index) => {
      const lines = rows.filter((row) => row.customer === customer).map(({ description, quantity, unitPrice }) => ({ description, quantity, unitPrice }));
      const subtotal = round(lines.reduce((sum, line) => sum + line.quantity * line.unitPrice, 0));
      const tax = round(subtotal * (input.taxRate / 100));
      return {
        number: `${input.series}-${input.period.replace("-", "")}-${String(index + 1).padStart(3, "0")}`,
        customer, customerTaxId: rows.find((row) => row.customer === customer && row.customerTaxId)?.customerTaxId,
        issueDate, dueDate: addDays(issueDate, input.dueDays), lines, subtotal, taxRate: input.taxRate, tax, total: round(subtotal + tax)
      };
    });
    const totals = {
      subtotal: round(invoices.reduce((sum, invoice) => sum + invoice.subtotal, 0)),
      tax: round(invoices.reduce((sum, invoice) => sum + invoice.tax, 0)),
      total: round(invoices.reduce((sum, invoice) => sum + invoice.total, 0))
    };
    const missingTaxId = invoices.filter((invoice) => !invoice.customerTaxId).map((invoice) => invoice.customer);
    const summaryMarkdown = md(
      `## Lote de facturas ${input.period} (borrador)`,
      table(["Número", "Cliente", "Base", "Impuesto", "Total", "Vence"], invoices.map((invoice) => [
        invoice.number, invoice.customer, formatMoney(invoice.subtotal, input.currency), formatMoney(invoice.tax, input.currency), formatMoney(invoice.total, input.currency), invoice.dueDate
      ])),
      `Total del lote: **${formatMoney(totals.total, input.currency)}** en ${invoices.length} facturas.`,
      missingTaxId.length ? `### Revisar antes de enviar\n${bullets(missingTaxId.map((name) => `${name}: falta el identificador fiscal.`))}` : null
    );
    const saved = await saveArtifact(ctx, {
      type: "invoice_batch", title: `Facturas ${input.period}`, note: "Lote en borrador",
      content: { period: input.period, currency: input.currency, invoices, totals, status: "draft", summaryMarkdown }
    });
    return savedOutput(saved, { count: invoices.length, totals, missingTaxId, markdown: summaryMarkdown }, `Preparé ${invoices.length} facturas por ${formatMoney(totals.total, input.currency)}.`);
  }
});

registerConnectorTool({
  id: "billing.send_invoices",
  name: "Emitir y enviar facturas",
  description: "Emite el lote aprobado en el sistema de facturación y lo envía a los clientes. Sale de Ágora: requiere aprobación.",
  category: "finanzas",
  connector: "facturación",
  risk: "publish",
  defaultEnabled: true,
  input: z.object({ artifactId: z.string().uuid() }),
  async mock(input, ctx) {
    const batch = await findArtifact(ctx, "invoice_batch", input.artifactId);
    if (!batch?.currentRevision) throw badRequest("no_invoice_batch", "No encontramos el lote de facturas.");
    const content = batch.currentRevision.content as { status?: string; invoices?: unknown[]; summaryMarkdown?: string };
    if (content.status === "sent") throw badRequest("already_sent", "Ese lote ya se envió.");
    const sentAt = new Date().toISOString();
    const saved = await saveArtifact(ctx, {
      type: "invoice_batch", title: batch.title, artifactId: batch.id, note: "Lote enviado",
      content: { ...content, status: "sent", sentAt, summaryMarkdown: md(content.summaryMarkdown ?? "", `**Enviado el ${sentAt.slice(0, 10)}.**`) }
    });
    const count = content.invoices?.length ?? 0;
    return savedOutput(saved, { sent: count, sentAt }, `Envié ${count} facturas.`);
  }
});

// --- Compras ------------------------------------------------------------------------------

type Tier = (typeof approvalTiers)[number];

export interface PurchaseLimits { autoApproveLimit: number; managerLimit: number; financeLimit: number }

/** Nivel de aprobación por importe: hasta el límite automático no se aprueba; luego responsable, finanzas y dirección. */
export function purchaseTier(amount: number, limits: PurchaseLimits): { tier: Tier; required: Tier[] } {
  if (amount <= limits.autoApproveLimit) return { tier: "auto", required: [] };
  if (amount <= limits.managerLimit) return { tier: "responsable", required: ["responsable"] };
  if (amount <= limits.financeLimit) return { tier: "finanzas", required: ["responsable", "finanzas"] };
  return { tier: "direccion", required: ["responsable", "finanzas", "direccion"] };
}

const limitsInput = {
  autoApproveLimit: z.number().min(0).default(300),
  managerLimit: z.number().min(0).default(2000),
  financeLimit: z.number().min(0).default(10000)
};

registerTool({
  id: "purchasing.register_request",
  name: "Registrar pedido de compra",
  description: "Registra un pedido de compra y calcula qué aprobaciones necesita según los umbrales de importe de la sala.",
  category: "compras",
  risk: "write",
  input: z.object({
    item: z.string().trim().min(1).max(300),
    vendor: z.string().trim().min(1).max(200),
    amount: z.number().min(0).max(1_000_000_000),
    currency: currency.default("EUR"),
    justification: z.string().trim().max(2000).default(""),
    costCenter: z.string().max(80).optional(),
    ...limitsInput
  }),
  async handler(input, ctx) {
    if (!(input.autoApproveLimit <= input.managerLimit && input.managerLimit <= input.financeLimit)) {
      throw badRequest("invalid_limits", "Los umbrales tienen que ir de menor a mayor: automático ≤ responsable ≤ finanzas.");
    }
    const { tier, required } = purchaseTier(input.amount, input);
    const requester = await onBehalfOf(ctx);
    const requesterName = requester ? (await findPeople(ctx.db, ctx.actor.orgId, [requester])).get(personKey(requester))?.name : undefined;
    const labels: Record<Tier, string> = { auto: "sin aprobación", responsable: "responsable del área", finanzas: "Finanzas", direccion: "Dirección" };
    const summaryMarkdown = md(
      `## Pedido de compra: ${input.item}`,
      `Proveedor: ${input.vendor} · Importe: **${formatMoney(input.amount, input.currency)}**${input.costCenter ? ` · Centro de coste: ${input.costCenter}` : ""}`,
      input.justification ? `**Para qué:** ${input.justification}` : null,
      `Aprobaciones necesarias: ${required.length ? required.map((item) => labels[item]).join(" → ") : "ninguna (bajo el límite automático)"}.`
    );
    const saved = await saveArtifact(ctx, {
      type: "purchase_request", title: `Compra: ${input.item}`, note: "Pedido registrado",
      content: {
        item: input.item, vendor: input.vendor, amount: input.amount, currency: input.currency, justification: input.justification,
        costCenter: input.costCenter, requestedBy: requesterName, tier, requiredApprovals: required, approvals: [],
        status: tier === "auto" ? "approved" : "pending", summaryMarkdown
      }
    });
    return savedOutput(saved, { tier, requiredApprovals: required, approvalCount: required.length, markdown: summaryMarkdown },
      `Pedido de ${formatMoney(input.amount, input.currency)}: ${required.length} aprobaciones.`);
  }
});

async function runApprovals(ctx: ToolContext, runId: string) {
  const rows = await ctx.db.query<{ step_id: string; name: string; decided_by_type: "human" | "agent" | null; decided_by_id: string | null; finished_at: string | Date | null }>(
    `SELECT s.step_id, s.name, s.decided_by_type, s.decided_by_id, s.finished_at
       FROM workflow_run_step s JOIN workflow_run w ON w.id = s.run_id
      WHERE w.id = $1 AND w.room_id = $2 AND w.org_id = $3 AND s.type = 'human_approval' AND s.status = 'succeeded'
      ORDER BY s.position`,
    [runId, ctx.roomId, ctx.actor.orgId]
  );
  return rows.filter((row) => row.decided_by_type && row.decided_by_id).map((row) => ({
    stepId: row.step_id, name: row.name, decidedBy: { type: row.decided_by_type!, id: row.decided_by_id! } as Principal,
    at: row.finished_at ? new Date(row.finished_at).toISOString() : undefined
  }));
}

registerTool({
  id: "purchasing.verify_approvals",
  name: "Control de segregación de funciones",
  description: "Comprueba que las aprobaciones de un pedido las dieron personas distintas (principio de los cuatro ojos).",
  category: "compras",
  risk: "read",
  input: z.object({ runId: z.string().uuid(), minDistinct: z.number().int().min(1).max(5).default(2) }),
  async handler(input, ctx) {
    const approvals = await runApprovals(ctx, input.runId);
    const distinct = new Set(approvals.map((item) => personKey(item.decidedBy)));
    if (distinct.size < input.minDistinct) {
      throw badRequest("segregation_required",
        `Este importe necesita la aprobación de al menos ${input.minDistinct} personas distintas; hubo ${distinct.size}. Volvé a pedir la compra para que la apruebe otra persona.`);
    }
    return { data: { approvals: approvals.length, distinctApprovers: distinct.size }, summary: `Aprobado por ${distinct.size} personas distintas.` };
  }
});

registerTool({
  id: "purchasing.close_request",
  name: "Cerrar pedido de compra",
  description: "Registra en el pedido quién aprobó cada nivel y lo deja aprobado.",
  category: "compras",
  risk: "write",
  input: z.object({ artifactId: z.string().uuid(), runId: z.string().uuid() }),
  async handler(input, ctx) {
    const request = await findArtifact(ctx, "purchase_request", input.artifactId);
    if (!request?.currentRevision) throw badRequest("no_purchase_request", "No encontramos el pedido de compra.");
    const approvals = await runApprovals(ctx, input.runId);
    const people = await findPeople(ctx.db, ctx.actor.orgId, approvals.map((item) => item.decidedBy));
    const entries = approvals.map((item) => ({ step: item.name, decidedBy: people.get(personKey(item.decidedBy))?.name, at: item.at }));
    const content = request.currentRevision.content as Record<string, unknown>;
    const summaryMarkdown = md(
      String(content.summaryMarkdown ?? ""),
      entries.length ? `### Aprobaciones\n${bullets(entries.map((entry) => `${entry.step}: ${entry.decidedBy ?? "—"}`))}` : "Aprobado automáticamente por importe."
    );
    const saved = await saveArtifact(ctx, {
      type: "purchase_request", title: request.title, artifactId: request.id, note: "Pedido aprobado",
      content: { ...content, approvals: entries, status: "approved", summaryMarkdown }
    });
    return savedOutput(saved, { status: "approved", approvals: entries }, `Pedido aprobado (${entries.length} aprobaciones).`);
  }
});
