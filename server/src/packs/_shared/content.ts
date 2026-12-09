import { z } from "zod";

/**
 * Piezas de los packs de departamento: además de su estructura propia llevan
 * `summaryMarkdown` (lo que la interfaz muestra hasta que lleguen los renderizadores) y
 * los campos genéricos del prototipo (name, headline, subtitle, points).
 */

export const text = (max = 300) => z.string().trim().max(max);
export const label = (max = 200) => z.string().trim().min(1).max(max);
export const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}/, "Usá fechas AAAA-MM-DD.");
export const money = z.number().min(0).max(1_000_000_000);
export const currency = z.string().regex(/^[A-Z]{3}$/, "Moneda ISO de tres letras (EUR, USD...).");
export const percent = z.number().min(0).max(100);
export const owner = text(120).optional();
export const driveCitation = z.object({
  fileId: z.string().max(100).optional(),
  fileName: text(200).optional(),
  page: z.number().int().min(1).max(10_000).optional(),
  quote: text(600).optional()
});

export const ui = {
  name: text(140).optional(),
  headline: text(240).optional(),
  subtitle: text(1000).optional(),
  points: z.array(text(1000)).max(200).optional(),
  color: z.string().regex(/^#[\da-f]{6}$/i).optional(),
  summaryMarkdown: z.string().max(20_000)
};

export const piece = <T extends z.ZodRawShape>(shape: T) => z.looseObject({ ...ui, ...shape });

// --- Markdown ---------------------------------------------------------------

export const bullets = (items: readonly string[]) => items.map((item) => `- ${item}`).join("\n");

export function table(headers: readonly string[], rows: ReadonlyArray<ReadonlyArray<string | number>>): string {
  const clean = (value: string | number) => String(value).replace(/\|/g, "/").replace(/\n/g, " ");
  return [
    `| ${headers.map(clean).join(" | ")} |`,
    `| ${headers.map(() => "---").join(" | ")} |`,
    ...rows.map((row) => `| ${row.map(clean).join(" | ")} |`)
  ].join("\n");
}

export const md = (...parts: Array<string | false | null | undefined>) => parts.filter(Boolean).join("\n\n").slice(0, 20_000);

export function formatMoney(amount: number, code = "EUR"): string {
  return `${new Intl.NumberFormat("es-ES", { maximumFractionDigits: 2, minimumFractionDigits: 0 }).format(amount)} ${code}`;
}

export const round = (value: number, digits = 2) => Math.round(value * 10 ** digits) / 10 ** digits;

export function addDays(date: string | Date, days: number): string {
  const base = typeof date === "string" ? new Date(`${date.slice(0, 10)}T00:00:00Z`) : new Date(date);
  base.setUTCDate(base.getUTCDate() + days);
  return base.toISOString().slice(0, 10);
}

export function addMonths(date: string, months: number): string {
  const base = new Date(`${date.slice(0, 10)}T00:00:00Z`);
  const day = base.getUTCDate();
  base.setUTCDate(1);
  base.setUTCMonth(base.getUTCMonth() + months);
  const last = new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth() + 1, 0)).getUTCDate();
  base.setUTCDate(Math.min(day, last));
  return base.toISOString().slice(0, 10);
}

export const today = () => new Date().toISOString().slice(0, 10);

export const fold = (value: string) => value.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
