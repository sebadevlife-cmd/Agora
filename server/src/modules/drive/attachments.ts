import { isUuid, type Queryable } from "../../lib/db.ts";
import { badRequest } from "../../lib/errors.ts";
import * as repo from "./repo.ts";

/**
 * Normaliza los adjuntos de un mensaje: los que traen fileId tienen que ser archivos vivos
 * de Drive en la misma sala, y su nombre, tipo y tamaño salen de la tabla, no del cliente.
 */
export async function resolveDriveAttachments(q: Queryable, roomId: string, attachments: readonly unknown[]): Promise<{ attachments: unknown[]; fileIds: string[] }> {
  const refs = attachments.map((item) => (item && typeof item === "object" ? (item as { fileId?: unknown }).fileId : undefined));
  const ids = refs.filter((id): id is string => id !== undefined && id !== null);
  if (!ids.length) return { attachments: [...attachments], fileIds: [] };
  if (!ids.every(isUuid)) throw badRequest("invalid_attachment", "Uno de los archivos adjuntos no está en el Drive de esta sala.");
  const rows = new Map((await repo.findFilesByIds(q, roomId, ids)).map((row) => [row.id, row]));
  const resolved = attachments.map((item, index) => {
    const id = refs[index];
    if (id === undefined || id === null) return item;
    const row = rows.get(id as string);
    if (!row) throw badRequest("invalid_attachment", "Uno de los archivos adjuntos no está en el Drive de esta sala.");
    return { kind: "drive_file", fileId: row.id, name: row.name, mimeType: row.mime, size: Number(row.size) };
  });
  return { attachments: resolved, fileIds: [...rows.keys()] };
}

export const linkFilesToMessage = repo.linkMessage;
