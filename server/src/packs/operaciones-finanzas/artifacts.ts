import { z } from "zod";
import { currency, isoDate, label, money, owner, percent, piece, text } from "../_shared/content.ts";

export const budgetSchema = piece({
  period: z.string().regex(/^\d{4}-\d{2}$/, "Usá AAAA-MM."),
  currency,
  varianceThresholdPct: percent,
  lines: z.array(z.object({
    account: label(120),
    category: z.enum(["ingreso", "gasto"]),
    budget: z.number(),
    actual: z.number(),
    variance: z.number(),
    variancePct: z.number(),
    flagged: z.boolean(),
    explanation: text(600).optional()
  })).min(1).max(200),
  totals: z.object({ income: z.number(), expenses: z.number(), result: z.number(), budgetResult: z.number() }),
  status: z.enum(["draft", "in_review", "closed"]).default("draft")
});

export const cashflowForecastSchema = piece({
  currency,
  startDate: isoDate,
  openingBalance: z.number(),
  minCash: money,
  weeks: z.array(z.object({ week: z.number().int().min(1), start: isoDate, inflows: money, outflows: money, net: z.number(), closing: z.number() })).min(1).max(53),
  assumptions: z.array(text(300)).max(30).default([]),
  alerts: z.array(text(300)).max(30).default([])
});

export const invoiceBatchSchema = piece({
  period: z.string().regex(/^\d{4}-\d{2}$/, "Usá AAAA-MM."),
  currency,
  invoices: z.array(z.object({
    number: label(40),
    customer: label(200),
    customerTaxId: text(30).optional(),
    issueDate: isoDate,
    dueDate: isoDate,
    lines: z.array(z.object({ description: label(300), quantity: z.number().min(0), unitPrice: z.number() })).min(1).max(100),
    subtotal: z.number(),
    taxRate: percent,
    tax: z.number(),
    total: z.number()
  })).max(500),
  totals: z.object({ subtotal: z.number(), tax: z.number(), total: z.number() }),
  status: z.enum(["draft", "approved", "sent"]).default("draft"),
  sentAt: z.string().optional()
});

export const approvalTiers = ["auto", "responsable", "finanzas", "direccion"] as const;

export const purchaseRequestSchema = piece({
  item: label(300),
  vendor: label(200),
  amount: money,
  currency,
  justification: text(2000),
  costCenter: text(80).optional(),
  requestedBy: owner,
  tier: z.enum(approvalTiers),
  requiredApprovals: z.array(z.enum(approvalTiers)).max(4),
  approvals: z.array(z.object({ step: label(60), decidedBy: text(120).optional(), at: z.string().optional() })).max(10).default([]),
  status: z.enum(["pending", "approved", "rejected"]).default("pending")
});
