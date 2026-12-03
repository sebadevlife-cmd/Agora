import { Buffer } from "node:buffer";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import XLSX from "xlsx";
import { getAgentTemplate } from "../src/modules/agents/config.ts";
import { loadTurnFiles, userMessageContent } from "../src/modules/agents/turn-input.ts";
import { runtimeOf } from "../src/modules/jobs/runtime.ts";
import { executeTool } from "../src/modules/tools/service.ts";
import { createTestContext, type TestContext } from "./helpers.ts";
import { client, type RuntimeClient } from "./runtime-support.ts";

let t: TestContext;
let seba: RuntimeClient;
let cookie: string;
let forma: string;
let marketing: string;
let rt: ReturnType<typeof runtimeOf>;

function multipart(name: string, mime: string, content: Buffer) {
  const boundary = "----agora" + Math.random().toString(16).slice(2);
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: ${mime}\r\n\r\n`),
    Buffer.from(content),
    Buffer.from(`\r\n--${boundary}--\r\n`)
  ]);
  return { body, contentType: `multipart/form-data; boundary=${boundary}` };
}

async function upload(roomId: string, name: string, content: Buffer, mime: string) {
  const { body, contentType } = multipart(name, mime, content);
  const res = await t.app.inject({
    method: "POST",
    url: `/api/v1/rooms/${roomId}/drive/files`,
    payload: body,
    headers: { cookie, "content-type": contentType }
  });
  expect(res.statusCode).toBe(201);
  return res.json().file as { id: string; name: string; mime: string; size: number };
}

function makeXlsx(rows: unknown[][], sheetName = "Hoja1"): Buffer {
  const workbook = XLSX.utils.book_new();
  const worksheet = XLSX.utils.aoa_to_sheet(rows);
  XLSX.utils.book_append_sheet(workbook, worksheet, sheetName);
  return XLSX.write(workbook, { type: "buffer", bookType: "xlsx" }) as Buffer;
}

function makeXls(rows: unknown[][], sheetName = "Hoja1"): Buffer {
  const workbook = XLSX.utils.book_new();
  const worksheet = XLSX.utils.aoa_to_sheet(rows);
  XLSX.utils.book_append_sheet(workbook, worksheet, sheetName);
  return XLSX.write(workbook, { type: "buffer", bookType: "xls" }) as Buffer;
}

beforeAll(async () => {
  t = await createTestContext();
  rt = runtimeOf(t.app.agora);
  cookie = await t.login("seba");
  seba = client(t.app, cookie);
  forma = t.seed.rooms.forma!;
  marketing = t.seed.rooms.marketing!;
});
afterAll(() => t.close());
afterEach(() => {
  delete process.env.DRIVE_SPREADSHEET_MAX_BYTES;
  delete process.env.DRIVE_SPREADSHEET_MAX_CELLS;
});

const readSheet = (fileId: string, args: Record<string, unknown> = {}) =>
  executeTool(rt, {
    toolId: "drive.read_spreadsheet",
    args: { fileId, ...args },
    actor: t.actor("seba"),
    roomId: forma
  });

describe("drive.read_spreadsheet", () => {
  it("lee xlsx con encabezado y filas", async () => {
    const rows: unknown[][] = [
      ["Nombre", "Edad", "Ciudad"],
      ["Ana", 30, "Mendoza"],
      ["Luis", 25, "Córdoba"]
    ];
    const file = await upload(forma, "contactos.xlsx", makeXlsx(rows), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    const result = await readSheet(file.id);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const data = result.data as { header: unknown[]; rows: unknown[][]; dimensions: { rows: number; columns: number }; selectedSheet: string };
    expect(data.selectedSheet).toBe("Hoja1");
    expect(data.dimensions).toEqual({ rows: 3, columns: 3 });
    expect(data.header).toEqual(["Nombre", "Edad", "Ciudad"]);
    expect(data.rows).toEqual([["Ana", "30", "Mendoza"], ["Luis", "25", "Córdoba"]]);
  });

  it("lee xls legacy y devuelve dimensiones, header y filas", async () => {
    const workbook = XLSX.utils.book_new();
    const rows = Array.from({ length: 110 }, (_, row) =>
      Array.from({ length: 17 }, (_, column) => row === 0 ? "Columna " + column : row + column));
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(rows), "Sheet 1");
    const bytes = XLSX.write(workbook, { type: "buffer", bookType: "biff8" });
    const file = await upload(forma, "ejemplo.xls", bytes, "application/vnd.ms-excel");
    const result = await readSheet(file.id, { maxRows: 5 });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const data = result.data as { dimensions: { rows: number; columns: number }; header: unknown[]; rows: unknown[][]; sheets: string[]; selectedSheet: string };
    expect(data.sheets).toContain("Sheet 1");
    expect(data.selectedSheet).toBe("Sheet 1");
    expect(data.dimensions.rows).toBeGreaterThan(100);
    expect(data.dimensions.columns).toBe(17);
    expect(data.header).toHaveLength(17);
    expect(data.rows).toHaveLength(5);
  });

  it("rechaza fileId de otra sala con no encontrado", async () => {
    const rows: unknown[][] = [["A"], ["B"]];
    const file = await upload(forma, "otra.xlsx", makeXlsx(rows), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    const result = await executeTool(rt, {
      toolId: "drive.read_spreadsheet",
      args: { fileId: file.id },
      actor: t.actor("seba"),
      roomId: marketing
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("not_found");
  });

  it("rechaza planillas que superan el límite de tamaño", async () => {
    process.env.DRIVE_SPREADSHEET_MAX_BYTES = "100";
    const rows: unknown[][] = [["Nombre"], ["Ana"], ["Luis"]];
    const file = await upload(forma, "grande.xlsx", makeXlsx(rows), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    const result = await readSheet(file.id);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("file_too_large");
  });

  it("respeta el límite de filas y avisa truncamiento", async () => {
    const rows: unknown[][] = [["N"], ...Array.from({ length: 150 }, (_, i) => [i + 1])];
    const file = await upload(forma, "largo.xlsx", makeXlsx(rows), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    const result = await readSheet(file.id);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const data = result.data as { rows: unknown[][]; truncated: boolean; range: { returnedRows: number } };
    expect(data.rows).toHaveLength(100);
    expect(data.truncated).toBe(true);
    expect(data.range.returnedRows).toBe(100);
  });

  it("respeta el límite de celdas y avisa truncamiento por celdas", async () => {
    process.env.DRIVE_SPREADSHEET_MAX_CELLS = "30";
    const header = ["A", "B", "C", "D", "E"];
    const rows: unknown[][] = [header, ...Array.from({ length: 50 }, (_, i) => [i, i, i, i, i])];
    const file = await upload(forma, "ancho.xlsx", makeXlsx(rows), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    const result = await readSheet(file.id, { maxRows: 100 });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const data = result.data as { rows: unknown[][]; truncated: boolean; truncatedByCells: boolean };
    expect(data.rows.length).toBeLessThanOrEqual(6);
    expect(data.truncated).toBe(true);
    expect(data.truncatedByCells).toBe(true);
  });

  it("permite cambiar de hoja y de rango de filas", async () => {
    const rowsA: unknown[][] = [["Nombre"], ["Ana"]];
    const rowsB: unknown[][] = [["Producto"], ["Zapas"]];
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(rowsA), "Socios");
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(rowsB), "Stock");
    const file = await upload(forma, "multi.xlsx", XLSX.write(workbook, { type: "buffer", bookType: "xlsx" }) as Buffer, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");

    const second = await readSheet(file.id, { sheet: "Stock", rowOffset: 0, maxRows: 1 });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    const data = second.data as { selectedSheet: string; header: unknown[]; rows: unknown[][] };
    expect(data.selectedSheet).toBe("Stock");
    expect(data.header).toEqual(["Producto"]);
    expect(data.rows).toEqual([["Zapas"]]);

    const offset = await readSheet(file.id, { sheet: "Socios", rowOffset: 1, maxRows: 1 });
    expect(offset.ok).toBe(true);
    if (!offset.ok) return;
    const data2 = offset.data as { rows: unknown[][] };
    expect(data2.rows).toEqual([]);
  });
});

describe("preview en el contexto del turno", () => {
  it("precarga un preview legible de la planilla adjunta en lugar de 'no pude leer'", async () => {
    const rows: unknown[][] = [["Nombre", "Edad"], ["Ana", 30], ["Luis", 25]];
    const file = await upload(forma, "adjunto.xlsx", makeXlsx(rows), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    const attachment = { kind: "drive_file", fileId: file.id, name: file.name, mimeType: file.mime, size: file.size };
    const files = await loadTurnFiles(t.db, forma, [attachment], "test");
    const content = userMessageContent("Revisá la planilla.", files, false);
    expect(Array.isArray(content)).toBe(true);
    const text = (content as { type: string; text: string }[]).filter((part) => part.type === "text").map((part) => part.text).join("\n");
    expect(text).toContain("Planilla «adjunto.xlsx»");
    expect(text).toContain("Hojas disponibles");
    expect(text).toContain("Nombre");
    expect(text).toContain("Edad");
    expect(text).not.toContain("No pude leer");
  });
});

describe("plantillas de agentes", () => {
  it("Tomás / Automatización de marketing recibe drive.read_spreadsheet por defecto", () => {
    const tomas = getAgentTemplate("mkt-automation")!;
    expect(tomas.toolIds).toContain("drive.read_spreadsheet");
  });
});
