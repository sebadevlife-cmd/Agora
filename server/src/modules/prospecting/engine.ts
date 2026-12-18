import { z } from "zod";
import { badRequest } from "../../lib/errors.ts";

export const line = (n: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(n)
    .regex(/^[^\r\n\0]+$/);
const optional = (n: number) =>
  z
    .string()
    .trim()
    .max(n)
    .regex(/^[^\r\n\0]*$/)
    .default("");
export const email = z.string().trim().toLowerCase().email().max(254);
export const briefSchema = z
  .object({
    name: line(100),
    site: optional(300),
    offer: line(500),
    segment: line(180),
    persona: line(160),
    market: optional(90),
    pain: optional(220),
    cta: line(160),
    booking: z.union([z.literal(""), z.url({ protocol: /^https$/ }).max(500)]).default(""),
    daily: z.number().int().min(1).max(100).default(10),
    start: z.number().int().min(0).max(23).default(8),
    end: z.number().int().min(1).max(24).default(17),
    follow: z.number().int().min(0).max(2).default(1),
    price: z.number().min(0).max(100).default(0),
  })
  .refine((data) => data.start < data.end, { message: "Revisá la franja horaria." });
export type Brief = z.infer<typeof briefSchema>;
export const leadSchema = z.object({
  email,
  name: optional(100),
  company: line(150),
  role: optional(120),
  market: optional(90),
  sector: optional(180),
  signal: optional(240),
});
export type Lead = z.infer<typeof leadSchema>;
export type Profile = Omit<Lead, "email"> & {
  source: string;
  verification: "valid" | "invalid" | "unknown";
  variant: "A" | "B";
  score: number;
  reasons: string[];
};
export const mail = z.object({ subject: line(180), body: z.string().trim().min(1).max(3500) });
export type Mail = z.infer<typeof mail>;
const words = (s: string) =>
  s
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(
      (w) =>
        w.length > 1 &&
        !["los", "las", "una", "con", "para", "the", "and", "de", "en", "el", "la", "del", "por", "que"].includes(w),
    );
const matches = (a: string, b: string) => words(a).some((w) => words(b).includes(w));
export function profile(
  b: Brief,
  lead: Lead,
  source: string,
  variant: "A" | "B",
  verification: Profile["verification"] = "unknown",
): Profile {
  const { email: _, ...info } = lead;
  const reasons: string[] = [];
  let score = 0;
  function add(points: number, label: string) {
    score += points;
    reasons.push(label + " +" + points);
  }
  if (matches(b.segment, [lead.company, lead.sector, lead.signal].join(" "))) add(30, "Sector");
  if (matches(b.persona, lead.role)) add(30, "Cargo");
  if (matches(b.market, lead.market)) add(15, "Mercado");
  if (lead.signal) add(15, "Señal");
  if (verification === "valid") add(10, "Correo verificado");
  return { ...info, source, variant, verification, score, reasons };
}
export function drafts(b: Brief, p: Profile): Mail[] {
  const greet = p.name ? `Hola, ${p.name.split(" ")[0]}.` : "Hola.";
  const cta = [b.cta, b.booking].filter(Boolean).join(" ");
  const hook = p.signal
    ? `Te escribo por este tema en ${p.company}: ${p.signal}.`
    : `Quería hablar con ${p.role || b.persona} en ${p.company}.`;
  const opener =
    p.variant === "B" && b.pain ? `¿Cómo están resolviendo en ${p.company} este desafío: ${b.pain}?` : hook;
  return [
    {
      subject: (p.variant === "A" ? "Una idea para " + p.company : p.company + " · " + b.name).slice(0, 180),
      body: `${greet}\n\n${opener}\n\n${b.offer}\n\n${cta}`,
    },
    {
      subject: "Una consulta para " + p.company,
      body: `${greet}\n\nRetomo mi mensaje sobre ${b.name}. ¿Te serviría ver un ejemplo para ${p.company}?\n\n${cta}`,
    },
    {
      subject: "Cierro el hilo con " + p.company,
      body: `${greet}\n\nCierro el hilo sobre ${b.name}. Si más adelante tiene sentido para ${p.company}, quedo a disposición.`,
    },
  ].slice(0, b.follow + 1);
}

// Quoted fields, escaped quotes, CRLF and common spreadsheet delimiters.
export function readSheet(text: string) {
  const raw = text.replace(/^\uFEFF/, "").trim();
  const separator = raw.split(/\r?\n/)[0]!.match(/[\t;,]/)?.[0] ?? ",";
  const rows: string[][] = [];
  let row: string[] = [],
    cell = "",
    quoted = false;
  for (let i = 0; i <= raw.length; i++) {
    const c = raw[i] ?? "\n";
    if (c === '"') {
      if (quoted && raw[i + 1] === '"') {
        cell += '"';
        i++;
      } else quoted = !quoted;
    } else if (!quoted && (c === separator || c === "\n")) {
      row.push(cell.trim());
      cell = "";
      if (c === "\n") {
        if (row.some(Boolean)) rows.push(row);
        row = [];
      }
    } else cell += c;
  }
  if (quoted || rows.length < 2 || rows.length > 501)
    throw badRequest("gtm_sheet", "Usá un encabezado y entre 1 y 500 filas. Revisá las comillas.");
  const columns: Record<string, string> = {
    email: "email",
    correo: "email",
    nombre: "name",
    name: "name",
    first_name: "name",
    empresa: "company",
    company: "company",
    company_domain: "company",
    cargo: "role",
    job_title: "role",
    role: "role",
    sector: "sector",
    industry: "sector",
    pais: "market",
    market: "market",
    country: "market",
    signal: "signal",
    senal: "signal",
  };
  const header = rows.shift()!.map((s) => columns[words(s).join("_")] || "");
  if (!header.includes("email") || !header.includes("company"))
    throw badRequest("gtm_columns", "Faltan las columnas email y empresa.");
  return rows.map((values) => Object.fromEntries(header.map((k, i) => [k, values[i] || ""])));
}
export function classify(text: string) {
  const s = words(text).join(" ");
  if (/\b(baja|unsubscribe|stop|no me escriban|no mas correos|remove me|no contactar)\b/.test(s)) return "blocked";
  if (/\b(no me interesa|no interesa|not interested|no gracias)\b/.test(s)) return "lost";
  if (/\b(demo|precio|interesa|interested|meeting|reunion|agendemos|price)\b/.test(s)) return "interested";
  return "reply";
}

// Allocate only new drafts. Keep one slot out of four for the challenger.
export type Arm = { variant: "A" | "B"; reached: number; positive: number };
export function preferred(rows: Arm[]) {
  const a = rows.find((r) => r.variant === "A"),
    b = rows.find((r) => r.variant === "B");
  if (!a || !b || Math.min(a.reached, b.reached) < 20) return null;
  const delta = a.positive / a.reached - b.positive / b.reached;
  return Math.abs(delta) < 0.1 - 1e-9 ? null : delta > 0 ? "A" : "B";
}
export function arm(position: number, winner: "A" | "B" | null) {
  if (!winner) return position % 2 ? "B" : "A";
  return position % 4 === 3 ? (winner === "A" ? "B" : "A") : winner;
}
