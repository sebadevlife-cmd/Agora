import type { ArtifactDto, RevisionDto } from "../../modules/artifacts/service.ts";

export type ExportTarget = "docs" | "slides" | "sheets";

const SHEET_TYPES = new Set(["budget", "kpi_report", "spreadsheet", "forecast", "financial_model", "sheet"]);
const SLIDE_TYPES = new Set(["deck", "presentation", "pitch"]);

/** document/plan -> Docs, deck -> Slides, budget/kpi_report -> Sheets. */
export function defaultTarget(type: string): ExportTarget {
  if (SLIDE_TYPES.has(type)) return "slides";
  if (SHEET_TYPES.has(type)) return "sheets";
  return "docs";
}

const escapeHtml = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const label = (key: string) => key.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());
const SKIP = new Set(["color", "name", "headline", "subtitle", "points"]);

function htmlValue(value: unknown, depth = 0): string {
  if (value === null || value === undefined || value === "") return "";
  if (Array.isArray(value)) {
    if (value.every((item) => !isRecord(item) && !Array.isArray(item))) {
      return `<ul>${value.map((item) => `<li>${escapeHtml(String(item))}</li>`).join("")}</ul>`;
    }
    return value.map((item) => htmlValue(item, depth + 1)).join("");
  }
  if (isRecord(value)) {
    const title = value.title ?? value.name ?? value.heading;
    const rest = Object.entries(value).filter(([key]) => !["title", "name", "heading"].includes(key));
    return `${title ? `<h${Math.min(depth + 3, 6)}>${escapeHtml(String(title))}</h${Math.min(depth + 3, 6)}>` : ""}` +
      rest.map(([key, item]) => (typeof item === "object" ? `<p><b>${escapeHtml(label(key))}</b></p>${htmlValue(item, depth + 1)}` : `<p><b>${escapeHtml(label(key))}:</b> ${escapeHtml(String(item))}</p>`)).join("");
  }
  return `<p>${escapeHtml(String(value))}</p>`;
}

/** HTML que Google Drive convierte a Google Docs al subirlo. */
export function renderDocHtml(artifact: Pick<ArtifactDto, "title" | "type">, revision: Pick<RevisionDto, "label" | "content">): string {
  const content = revision.content;
  const parts = [`<h1>${escapeHtml(String(content.headline ?? artifact.title))}</h1>`];
  if (content.subtitle) parts.push(`<p><i>${escapeHtml(String(content.subtitle))}</i></p>`);
  if (Array.isArray(content.points) && content.points.length) parts.push(htmlValue(content.points));
  for (const [key, value] of Object.entries(content)) {
    if (SKIP.has(key)) continue;
    parts.push(`<h2>${escapeHtml(label(key))}</h2>${htmlValue(value, 0)}`);
  }
  parts.push(`<p><small>Exportado desde Ágora · ${escapeHtml(artifact.title)} ${escapeHtml(revision.label)}</small></p>`);
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(artifact.title)}</title></head><body>${parts.join("")}</body></html>`;
}

const text = (value: unknown): string => {
  if (value === null || value === undefined) return "";
  if (Array.isArray(value)) return value.map(text).filter(Boolean).join("\n");
  if (isRecord(value)) return Object.values(value).map(text).filter(Boolean).join(" · ");
  return String(value);
};

export function renderSlides(artifact: Pick<ArtifactDto, "title">, revision: Pick<RevisionDto, "content">): Array<{ title: string; body: string }> {
  const content = revision.content;
  if (Array.isArray(content.slides) && content.slides.length) {
    return content.slides.slice(0, 100).map((slide, index) => {
      if (!isRecord(slide)) return { title: `Diapositiva ${index + 1}`, body: text(slide) };
      const title = String(slide.title ?? slide.headline ?? slide.heading ?? `Diapositiva ${index + 1}`);
      const body = text(slide.body ?? slide.points ?? slide.bullets ?? slide.text ?? slide.content ?? "");
      return { title, body };
    });
  }
  const slides = [{ title: String(content.headline ?? artifact.title), body: String(content.subtitle ?? "") }];
  if (Array.isArray(content.points)) for (const point of content.points.slice(0, 99)) slides.push({ title: String(point).split(/[.:]/)[0]!.slice(0, 80), body: String(point) });
  return slides;
}

const csvCell = (value: unknown) => {
  const raw = value === null || value === undefined ? "" : typeof value === "object" ? JSON.stringify(value) : String(value);
  // Evita la inyección de fórmulas al abrir el CSV en Sheets.
  const safe = /^[=+\-@]/.test(raw) && !/^-?\d+([.,]\d+)?$/.test(raw) ? `'${raw}` : raw;
  return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, "\"\"")}"` : safe;
};

/** CSV que Drive convierte a Google Sheets: la primera lista de filas que encuentre, o clave/valor. */
export function renderSheetCsv(artifact: Pick<ArtifactDto, "title">, revision: Pick<RevisionDto, "content">): string {
  const content = revision.content;
  const tableKey = ["rows", "lines", "items", "kpis", "metrics", "entries", "table"].find((key) => Array.isArray(content[key]) && (content[key] as unknown[]).length);
  if (tableKey) {
    const rows = content[tableKey] as unknown[];
    if (rows.every(Array.isArray)) return (rows as unknown[][]).map((row) => row.map(csvCell).join(",")).join("\n");
    const records = rows.map((row) => (isRecord(row) ? row : { valor: row }));
    const columns = [...new Set(records.flatMap((row) => Object.keys(row)))];
    return [columns.map(csvCell).join(","), ...records.map((row) => columns.map((column) => csvCell(row[column])).join(","))].join("\n");
  }
  const lines = [["Campo", "Valor"].join(",")];
  lines.push(["Título", csvCell(artifact.title)].join(","));
  for (const [key, value] of Object.entries(content)) {
    if (key === "color") continue;
    if (Array.isArray(value)) value.forEach((item, index) => lines.push([csvCell(`${label(key)} ${index + 1}`), csvCell(text(item))].join(",")));
    else lines.push([csvCell(label(key)), csvCell(text(value))].join(","));
  }
  return lines.join("\n");
}
