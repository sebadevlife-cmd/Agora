import { Readable } from "node:stream";
import { z } from "zod";
import XLSX from "xlsx";
import { isUuid, type Queryable } from "../../lib/db.ts";
import { badRequest, notFound } from "../../lib/errors.ts";
import { registerTool, type ToolContext } from "../tools/registry.ts";
import { findFile } from "./repo.ts";
import { getDrive } from "./routes.ts";
import { loadDriveSettings } from "./settings.ts";
import { createStorage, type StorageDriver } from "./storage.ts";

const SHEET_EXTS = /\.(xlsx?|csv|tsv)$/i;
const SHEET_MIMES = /^(application\/(vnd\.openxmlformats-officedocument\.spreadsheetml\.sheet|vnd\.ms-excel)|text\/(csv|tab-separated-values))$/i;

export function isSpreadsheet(fileName: string, mime = ""): boolean {
  return SHEET_EXTS.test(fileName) || SHEET_MIMES.test(mime);
}

const envSchema = z.object({
  DRIVE_SPREADSHEET_MAX_BYTES: z.coerce.number().int().positive().default(20 * 1024 * 1024),
  DRIVE_SPREADSHEET_MAX_ROWS: z.coerce.number().int().positive().default(1000),
  DRIVE_SPREADSHEET_PREVIEW_ROWS: z.coerce.number().int().positive().default(50),
  DRIVE_SPREADSHEET_MAX_CELLS: z.coerce.number().int().positive().default(50_000)
});

function spreadsheetSettings() {
  return envSchema.parse(Object.fromEntries(Object.entries(process.env).filter(([, value]) => value !== "")));
}

function driveStorage(): StorageDriver {
  const drive = getDrive();
  if (drive) return drive.storage;
  return createStorage(loadDriveSettings(process.env, process.env.NODE_ENV || "development"));
}

async function readBytes(stream: Readable, max: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (total + buf.length > max) {
      chunks.push(buf.subarray(0, max - total));
      total = max;
      break;
    }
    total += buf.length;
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

export async function readDriveFile(q: Queryable, roomId: string, fileId: string, maxBytes: number): Promise<{ row: { name: string; mime: string; size: number; storage_key: string }; bytes: Buffer }> {
  if (!isUuid(fileId)) throw notFound("No encontramos el archivo.");
  const row = await findFile(q, roomId, fileId);
  if (!row) throw notFound("No encontramos el archivo.");
  const stream = await driveStorage().read(row.storage_key);
  const bytes = await readBytes(stream, maxBytes + 1);
  if (bytes.length > maxBytes) {
    throw badRequest("file_too_large", `El archivo supera el límite de ${Math.round(maxBytes / 1024 / 1024)} MB para lectura.`);
  }
  return { row: { ...row, size: Number(row.size) }, bytes };
}

export interface SpreadsheetOptions {
  sheet?: string;
  headerRow?: number;
  rowOffset?: number;
  maxRows?: number;
}

export interface SpreadsheetPreview {
  fileName: string;
  sheets: string[];
  selectedSheet: string;
  dimensions: { rows: number; columns: number };
  header: (string | null)[];
  rows: unknown[][];
  totalRows: number;
  truncated: boolean;
  truncatedByCells: boolean;
  range: { headerRow: number; startRow: number; endRow: number; returnedRows: number };
}

function asString(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return String(value);
}

function padHeader(header: (string | null)[], columns: number): (string | null)[] {
  if (header.length >= columns) return header.slice(0, columns);
  const padded = [...header];
  for (let i = header.length; i < columns; i += 1) padded.push(`Columna ${i + 1}`);
  return padded;
}

export function parseSpreadsheet(buffer: Buffer, fileName: string, options: SpreadsheetOptions = {}): SpreadsheetPreview {
  const { sheet, headerRow = 1, rowOffset = 0, maxRows = spreadsheetSettings().DRIVE_SPREADSHEET_PREVIEW_ROWS } = options;
  const maxCells = spreadsheetSettings().DRIVE_SPREADSHEET_MAX_CELLS;
  const absoluteMaxRows = spreadsheetSettings().DRIVE_SPREADSHEET_MAX_ROWS;
  const clampedMaxRows = Math.min(Math.max(1, maxRows), absoluteMaxRows);

  const workbook = XLSX.read(buffer, { type: "buffer", cellFormula: false, cellNF: false, cellStyles: false });
  const sheets = workbook.SheetNames;
  if (!sheets.length) throw badRequest("empty_spreadsheet", "El archivo no tiene hojas.");
  const selectedSheet = sheet && sheets.includes(sheet) ? sheet : sheets[0]!;
  const worksheet = workbook.Sheets[selectedSheet]!;

  // Convertimos a filas con valores formateados (fechas como texto, números legibles).
  const allRows = XLSX.utils.sheet_to_json(worksheet, { header: 1, raw: false, blankrows: false }) as unknown[][];
  const totalRows = allRows.length;
  const headerIndex = Math.max(0, Math.min(headerRow - 1, totalRows - 1));
  const rawHeader = (allRows[headerIndex] ?? []).map(asString);
  const dataStartIndex = headerIndex + 1 + Math.max(0, rowOffset);
  const availableRows = Math.max(0, totalRows - dataStartIndex);

  const columns = rawHeader.length || (allRows[dataStartIndex] ?? []).length || 0;
  const header = padHeader(rawHeader, columns);

  // Límite de celdas: no devolvemos más filas de las que quepan en el tope global.
  const rowsToReturn = Math.min(clampedMaxRows, availableRows, columns > 0 ? Math.floor(maxCells / Math.max(1, columns)) : availableRows);
  const rows = allRows.slice(dataStartIndex, dataStartIndex + rowsToReturn).map((row) =>
    Array.from({ length: columns }, (_, i) => asString(row[i] ?? null))
  );

  const truncated = rowsToReturn < availableRows;
  const truncatedByCells = rowsToReturn < Math.min(clampedMaxRows, availableRows);

  return {
    fileName,
    sheets,
    selectedSheet,
    dimensions: { rows: totalRows, columns },
    header,
    rows,
    totalRows,
    truncated,
    truncatedByCells,
    range: {
      headerRow: headerIndex + 1,
      startRow: dataStartIndex + 1,
      endRow: dataStartIndex + rowsToReturn,
      returnedRows: rows.length
    }
  };
}

export function previewText(preview: SpreadsheetPreview, maxRows = 10): string {
  const lines = [
    `Planilla «${preview.fileName}» — hoja «${preview.selectedSheet}» (${preview.dimensions.rows} filas × ${preview.dimensions.columns} columnas).`,
    `Hojas disponibles: ${preview.sheets.join(", ")}.`,
    `Encabezado: ${preview.header.map((h) => h ?? "(vacío)").join(" | ")}.`
  ];
  const shown = preview.rows.slice(0, maxRows);
  if (shown.length) {
    lines.push("Primeras filas:");
    for (const row of shown) lines.push(row.map((cell) => cell ?? "—").join(" | "));
  }
  if (preview.truncated) {
    lines.push(`[Se muestran ${shown.length} de ${preview.totalRows} filas; usá drive.read_spreadsheet con rowOffset para leer más.]`);
  }
  return lines.join("\n");
}

const inputSchema = z.object({
  fileId: z.string().uuid(),
  sheet: z.string().max(100).optional(),
  headerRow: z.number().int().min(1).default(1),
  rowOffset: z.number().int().min(0).default(0),
  maxRows: z.number().int().min(1).max(1000).default(100)
});

registerTool({
  id: "drive.read_spreadsheet",
  name: "Leer planilla",
  description: "Lee una planilla (.xls, .xlsx, .csv, .tsv) de Drive de la sala y devuelve sus hojas, dimensiones, encabezado y un rango de filas. Si la hoja es muy grande, devuelve un preview acotado y avisa cómo pedir el resto.",
  category: "drive",
  risk: "read",
  input: inputSchema,
  async handler(input, ctx: ToolContext) {
    const settings = spreadsheetSettings();
    const { row, bytes } = await readDriveFile(ctx.db, ctx.roomId, input.fileId, settings.DRIVE_SPREADSHEET_MAX_BYTES);
    if (!isSpreadsheet(row.name, row.mime)) {
      throw badRequest("not_spreadsheet", "El archivo no es una planilla soportada (.xls, .xlsx, .csv, .tsv).");
    }
    const preview = parseSpreadsheet(bytes, row.name, {
      sheet: input.sheet,
      headerRow: input.headerRow,
      rowOffset: input.rowOffset,
      maxRows: input.maxRows
    });
    return {
      data: {
        file: { id: input.fileId, name: row.name, size: row.size, mime: row.mime },
        sheets: preview.sheets,
        selectedSheet: preview.selectedSheet,
        dimensions: preview.dimensions,
        header: preview.header,
        rows: preview.rows,
        range: preview.range,
        truncated: preview.truncated,
        truncatedByCells: preview.truncatedByCells
      },
      summary: `Leí «${row.name}» (${preview.selectedSheet}: ${preview.dimensions.rows} filas × ${preview.dimensions.columns} columnas; devolví ${preview.rows.length}).`
    };
  }
});
