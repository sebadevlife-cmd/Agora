import type { Queryable } from "../../lib/db.ts";
import { badRequest } from "../../lib/errors.ts";

export async function roomHumanEmails(q: Queryable, roomId: string): Promise<Array<{ id: string; name: string; email: string }>> {
  return q.query(
    `SELECT u.id, u.name, lower(u.email) AS email FROM room_membership m JOIN app_user u ON u.id = m.principal_id
      WHERE m.room_id = $1 AND m.principal_type = 'human' AND u.disabled_at IS NULL ORDER BY u.name`,
    [roomId]
  );
}

/** Carpeta destino: sólo carpetas (o unidades) vinculadas a esta sala, para que un agente no escriba en cualquier lado. */
export async function linkedFolder(q: Queryable, roomId: string, folderId: string | undefined): Promise<string[] | undefined> {
  if (!folderId) return undefined;
  const rows = await q.query(
    `SELECT 1 FROM google_link l WHERE l.room_id = $1 AND l.deleted_at IS NULL AND l.kind IN ('folder', 'shared_drive') AND l.google_id = $2
     UNION ALL
     SELECT 1 FROM google_item i JOIN google_link l ON l.id = i.link_id
      WHERE l.room_id = $1 AND l.deleted_at IS NULL AND i.google_file_id = $2 AND i.index_status = 'folder' LIMIT 1`,
    [roomId, folderId]
  );
  if (!rows.length) throw badRequest("google_folder_not_linked", "Esa carpeta de Google Drive no está vinculada a la sala.");
  return [folderId];
}

/** Enlace a la sala para eventos de calendario y mails. */
export const roomUrl = (publicBaseUrl: string, roomId: string) => `${publicBaseUrl}/?room=${roomId}`;
