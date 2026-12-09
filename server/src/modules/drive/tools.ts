import { z } from "zod";
import { badRequest } from "../../lib/errors.ts";
import { registerTool } from "../tools/registry.ts";
import { listFiles } from "./repo.ts";
import { isSpreadsheet, readDriveFile } from "./spreadsheet.ts";

const TEXT_MIME = /^(text\/|application\/(json|xml|javascript|yaml|x-yaml)$)/i;
const TEXT_EXTENSION = /\.(txt|md|log|json|jsonl|xml|ya?ml|toml|ini|sql|[cm]?[jt]sx?|py|go|rs|java|css|html|sh|ps1)$/i;

registerTool({
  id: "drive.list_files",
  name: "Listar archivos de la sala",
  description: "Lista archivos recientes del Drive de esta sala con los identificadores para drive.read_file o drive.read_spreadsheet. Podés acotar por carpeta exacta.",
  category: "drive",
  risk: "read",
  input: z.object({ folder: z.string().max(400).optional(), limit: z.number().int().min(1).max(100).default(50) }),
  async handler(input, ctx) {
    const rows = await listFiles(ctx.db, ctx.roomId, input);
    const files = rows.map(({ id, name, mime, folder, size }) => ({ id, name, mime, folder, size: Number(size) }));
    return { data: { files }, summary: `Encontré ${files.length} archivos en la sala.` };
  }
});

registerTool({
  id: "drive.read_file",
  name: "Leer archivo de texto de la sala",
  description: "Lee texto y código UTF-8 del Drive de esta sala por identificador. Devuelve un fragmento de hasta 8.000 caracteres y el offset para continuar. Para planillas usá drive.read_spreadsheet.",
  category: "drive",
  risk: "read",
  input: z.object({ fileId: z.string().uuid(), offset: z.number().int().nonnegative().default(0) }),
  async handler(input, ctx) {
    const { row, bytes } = await readDriveFile(ctx.db, ctx.roomId, input.fileId, 2 * 1024 * 1024);
    if (isSpreadsheet(row.name, row.mime)) throw badRequest("use_spreadsheet_reader", "Usá drive.read_spreadsheet para leer este archivo.");
    if ((!TEXT_MIME.test(row.mime) && !TEXT_EXTENSION.test(row.name)) || bytes.includes(0)) {
      throw badRequest("unsupported_file_type", "Este lector admite archivos de texto y código en UTF-8.");
    }
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw badRequest("unsupported_file_type", "Este archivo no contiene texto UTF-8.");
    }
    const content = text.slice(input.offset, input.offset + 8000);
    const end = input.offset + content.length;
    return {
      data: { name: row.name, content, offset: input.offset, nextOffset: end < text.length ? end : null },
      summary: `Leí ${content.length} caracteres de «${row.name}».`
    };
  }
});
