import type { Queryable } from "../../lib/db.ts";
import type { Principal } from "../../lib/principal.ts";

export interface DriveFileRow {
  id: string;
  org_id: string;
  room_id: string;
  folder: string;
  name: string;
  mime: string;
  size: string;
  sha256: string;
  storage_driver: "local" | "s3";
  storage_key: string;
  uploaded_by_type: "human" | "agent";
  uploaded_by_id: string;
  message_id: string | null;
  artifact_revision_id: string | null;
  deleted_at: Date | null;
  created_at: Date;
}

export interface InsertFile {
  id: string;
  orgId: string;
  roomId: string;
  folder: string;
  name: string;
  mime: string;
  size: number;
  sha256: string;
  driver: "local" | "s3";
  storageKey: string;
  uploadedBy: Principal;
  messageId: string | null;
  artifactRevisionId: string | null;
}

export async function insertFile(q: Queryable, file: InsertFile): Promise<DriveFileRow> {
  const [row] = await q.query<DriveFileRow>(
    `INSERT INTO drive_file (id, org_id, room_id, folder, name, mime, size, sha256, storage_driver, storage_key,
                             uploaded_by_type, uploaded_by_id, message_id, artifact_revision_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) RETURNING *`,
    [file.id, file.orgId, file.roomId, file.folder, file.name, file.mime, file.size, file.sha256, file.driver, file.storageKey,
      file.uploadedBy.type, file.uploadedBy.id, file.messageId, file.artifactRevisionId]
  );
  return row!;
}

export async function listFiles(q: Queryable, roomId: string, options: { folder?: string; limit: number }): Promise<DriveFileRow[]> {
  const params: unknown[] = [roomId, options.limit];
  let filter = "";
  if (options.folder !== undefined) {
    params.push(options.folder);
    filter = " AND folder = $3";
  }
  return q.query<DriveFileRow>(
    `SELECT * FROM drive_file WHERE room_id = $1 AND deleted_at IS NULL${filter} ORDER BY created_at DESC, id DESC LIMIT $2`,
    params
  );
}

export async function listFolders(q: Queryable, roomId: string): Promise<Array<{ folder: string; count: number }>> {
  return q.query(
    `SELECT folder, count(*)::int AS count FROM drive_file
      WHERE room_id = $1 AND deleted_at IS NULL GROUP BY folder ORDER BY folder`,
    [roomId]
  );
}

export async function findFile(q: Queryable, roomId: string, fileId: string, forUpdate = false): Promise<DriveFileRow | undefined> {
  const [row] = await q.query<DriveFileRow>(
    `SELECT * FROM drive_file WHERE id = $1 AND room_id = $2 AND deleted_at IS NULL${forUpdate ? " FOR UPDATE" : ""}`,
    [fileId, roomId]
  );
  return row;
}

/** Para la descarga firmada: la firma ya prueba el permiso, pero el archivo tiene que seguir vivo. */
export async function findLiveFile(q: Queryable, fileId: string): Promise<DriveFileRow | undefined> {
  const [row] = await q.query<DriveFileRow>(
    "SELECT * FROM drive_file WHERE id = $1 AND deleted_at IS NULL",
    [fileId]
  );
  return row;
}

export async function findFilesByIds(q: Queryable, roomId: string, ids: readonly string[]): Promise<DriveFileRow[]> {
  if (!ids.length) return [];
  return q.query<DriveFileRow>(
    "SELECT * FROM drive_file WHERE room_id = $1 AND id = ANY($2::uuid[]) AND deleted_at IS NULL",
    [roomId, [...new Set(ids)]]
  );
}

export async function markDeleted(q: Queryable, fileId: string): Promise<void> {
  await q.query("UPDATE drive_file SET deleted_at = now() WHERE id = $1", [fileId]);
}

export async function linkMessage(q: Queryable, fileIds: readonly string[], messageId: string): Promise<void> {
  if (!fileIds.length) return;
  await q.query("UPDATE drive_file SET message_id = $2 WHERE id = ANY($1::uuid[]) AND message_id IS NULL", [[...fileIds], messageId]);
}

export async function revisionInRoom(q: Queryable, roomId: string, revisionId: string): Promise<boolean> {
  const rows = await q.query(
    `SELECT 1 FROM artifact_revision ar JOIN artifact a ON a.id = ar.artifact_id
      WHERE ar.id = $1 AND a.room_id = $2`,
    [revisionId, roomId]
  );
  return rows.length > 0;
}

export async function messageInRoom(q: Queryable, roomId: string, messageId: string): Promise<boolean> {
  return (await q.query("SELECT 1 FROM message WHERE id = $1 AND room_id = $2", [messageId, roomId])).length > 0;
}
