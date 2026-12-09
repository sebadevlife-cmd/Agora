import { GOOGLE_MIME, GoogleApiError, type GFile, type GoogleApi } from "./api.ts";
import type { GoogleSettings } from "./settings.ts";

/** Una sección del documento con su ancla (encabezado, hoja, diapositiva o página). */
export interface Section {
  anchor: Record<string, unknown>;
  label: string;
  /** Enlace directo a la sección cuando Google lo permite (diapositivas). */
  url?: string;
  text: string;
}

export type Extraction =
  | { status: "indexed"; sections: Section[] }
  | { status: "unsupported" | "too_large" | "folder"; reason: string };

const OFFICE = new Set([
  "application/pdf",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.ms-powerpoint",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "application/rtf",
  "application/vnd.oasis.opendocument.text"
]);
const SPREADSHEET_OFFICE = new Set([
  "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
]);
const TEXT = /^(text\/[\w.+-]+|application\/(json|xml|x-yaml|yaml))$/;

const slug = (text: string) => text.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60);

/** Markdown exportado de Docs -> una sección por encabezado, con la ruta de títulos como ancla. */
export function markdownSections(markdown: string): Section[] {
  const sections: Section[] = [];
  const path: string[] = [];
  let current: { heading: string; level: number; lines: string[] } = { heading: "", level: 0, lines: [] };
  const flush = () => {
    const text = current.lines.join("\n").trim();
    if (!text && !current.heading) return;
    const label = path.filter(Boolean).join(" › ");
    sections.push({ anchor: { heading: current.heading || null, path: [...path], slug: current.heading ? slug(current.heading) : null }, label, text: text || current.heading });
  };
  for (const line of markdown.replace(/\r\n/g, "\n").split("\n")) {
    const match = /^(#{1,6})\s+(.*)$/.exec(line);
    if (match) {
      flush();
      const level = match[1]!.length;
      const heading = match[2]!.replace(/[*_`]/g, "").trim();
      path.splice(level - 1);
      path[level - 1] = heading;
      current = { heading, level, lines: [] };
    } else {
      current.lines.push(line);
    }
  }
  flush();
  return sections.filter((section) => section.text.trim());
}

/** CSV -> bloques de filas que repiten el encabezado (las filas se citan por número). */
export function csvSections(csv: string, sheet = "Hoja 1", rowsPerBlock = 40): Section[] {
  const rows = csv.replace(/\r\n/g, "\n").split("\n").filter((row) => row.trim());
  if (!rows.length) return [];
  const [head, ...body] = rows;
  if (!body.length) return [{ anchor: { sheet, rows: "1" }, label: `${sheet} · fila 1`, text: head! }];
  const sections: Section[] = [];
  for (let i = 0; i < body.length; i += rowsPerBlock) {
    const from = i + 2;
    const to = Math.min(i + rowsPerBlock, body.length) + 1;
    sections.push({ anchor: { sheet, rows: `${from}-${to}` }, label: `${sheet} · filas ${from}–${to}`, text: [head, ...body.slice(i, i + rowsPerBlock)].join("\n") });
  }
  return sections;
}

/** Texto con saltos de página (\f) -> una sección por página. */
export function pagedSections(text: string): Section[] {
  const pages = text.split("\f");
  if (pages.length === 1) return [{ anchor: { page: null }, label: "", text: text.trim() }].filter((s) => s.text);
  return pages
    .map((page, index) => ({ anchor: { page: index + 1 }, label: `página ${index + 1}`, text: page.trim() }))
    .filter((section) => section.text);
}

export async function extractFile(api: GoogleApi, token: string, file: GFile, settings: Pick<GoogleSettings, "maxFileBytes" | "convertOffice">): Promise<Extraction> {
  const mime = file.mimeType;
  if (mime === GOOGLE_MIME.folder) return { status: "folder", reason: "" };
  if (file.size && file.size > settings.maxFileBytes) return { status: "too_large", reason: "El archivo supera el máximo para indexar." };

  if (mime === GOOGLE_MIME.doc) {
    let markdown: string;
    try {
      markdown = await api.exportFile(token, file.id, "text/markdown");
    } catch (error) {
      if (!(error instanceof GoogleApiError) || error.status !== 400) throw error;
      markdown = await api.exportFile(token, file.id, "text/plain");
    }
    return { status: "indexed", sections: markdownSections(markdown) };
  }
  if (mime === GOOGLE_MIME.sheet) {
    return { status: "indexed", sections: csvSections(await api.exportFile(token, file.id, "text/csv")) };
  }
  if (mime === GOOGLE_MIME.slides) {
    const slides = await api.slideTexts(token, file.id);
    return {
      status: "indexed",
      sections: slides
        .map((slide, index) => ({
          anchor: { slide: index + 1, objectId: slide.objectId },
          label: `diapositiva ${index + 1}`,
          url: `${file.webViewLink.split("#")[0]}#slide=id.${slide.objectId}`,
          text: slide.text
        }))
        .filter((section) => section.text.trim())
    };
  }
  if (OFFICE.has(mime) || SPREADSHEET_OFFICE.has(mime)) {
    if (!settings.convertOffice) return { status: "unsupported", reason: "La conversión de PDF y Office está desactivada (GOOGLE_CONVERT_OFFICE)." };
    let copyId: string;
    try {
      copyId = await api.convertToDoc(token, file.id);
    } catch (error) {
      if (error instanceof GoogleApiError && error.statusCode === 403) {
        return { status: "unsupported", reason: "Para leer PDF y Office hace falta sumar el permiso de escritura de Drive (drive_write)." };
      }
      throw error;
    }
    try {
      const text = await api.exportFile(token, copyId, "text/plain");
      return { status: "indexed", sections: pagedSections(text) };
    } finally {
      await api.deleteFile(token, copyId).catch(() => undefined);
    }
  }
  if (TEXT.test(mime)) {
    const data = await api.download(token, file.id, settings.maxFileBytes);
    return { status: "indexed", sections: pagedSections(data.toString("utf8")) };
  }
  return { status: "unsupported", reason: "Todavía no extraemos texto de este tipo de archivo." };
}

export interface Chunk {
  position: number;
  anchor: Record<string, unknown>;
  label: string;
  url?: string;
  content: string;
}

/** Fragmentos de ~1200 caracteres por párrafos, sin cruzar secciones (cada uno conserva su ancla). */
export function chunkSections(sections: Section[], max = 1200, overlap = 150): Chunk[] {
  const chunks: Chunk[] = [];
  for (const section of sections) {
    const paragraphs = section.text.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
    let buffer = "";
    const push = (content: string) => {
      if (content.trim()) chunks.push({ position: chunks.length, anchor: section.anchor, label: section.label, url: section.url, content: content.trim() });
    };
    for (const paragraph of paragraphs) {
      if (paragraph.length > max) {
        push(buffer);
        buffer = "";
        for (let i = 0; i < paragraph.length; i += max - overlap) push(paragraph.slice(i, i + max));
        continue;
      }
      if (buffer && buffer.length + paragraph.length + 2 > max) {
        push(buffer);
        buffer = "";
      }
      buffer = buffer ? `${buffer}\n\n${paragraph}` : paragraph;
    }
    push(buffer);
  }
  return chunks;
}

export const fold = (text: string) => text.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");

/** Términos de búsqueda saneados para to_tsquery (prefijos, OR). */
export function searchTerms(query: string): string[] {
  return [...new Set(fold(query).split(/[^a-z0-9ñ]+/).filter((term) => term.length >= 2))].slice(0, 12);
}

export function snippetFor(content: string, terms: string[], size = 280): string {
  const folded = fold(content);
  const index = terms.map((term) => folded.indexOf(term)).filter((i) => i >= 0).sort((a, b) => a - b)[0] ?? 0;
  const start = Math.max(0, index - 80);
  const text = content.slice(start, start + size).replace(/\s+/g, " ").trim();
  return `${start > 0 ? "…" : ""}${text}${start + size < content.length ? "…" : ""}`;
}
