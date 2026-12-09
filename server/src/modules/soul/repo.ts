import { json, type Queryable } from "../../lib/db.ts";
import type { Principal } from "../../lib/principal.ts";

export interface SoulRow {
  id: string;
  org_id: string;
  room_id: string | null;
  version: number;
  markdown: string;
  fields: Record<string, unknown>;
  updated_by_type: "human" | "agent";
  updated_by_id: string;
  created_at: Date;
  updated_at: Date;
}

export interface SoulVersionRow {
  id: string;
  soul_id: string;
  version: number;
  markdown: string;
  fields: Record<string, unknown>;
  note: string;
  author_type: "human" | "agent";
  author_id: string;
  created_at: Date;
}

export async function findRoomSoul(q: Queryable, roomId: string, forUpdate = false): Promise<SoulRow | undefined> {
  const [row] = await q.query<SoulRow>(`SELECT * FROM soul WHERE room_id = $1${forUpdate ? " FOR UPDATE" : ""}`, [roomId]);
  return row;
}

export async function findOrgSoul(q: Queryable, orgId: string, forUpdate = false): Promise<SoulRow | undefined> {
  const [row] = await q.query<SoulRow>(
    `SELECT * FROM soul WHERE org_id = $1 AND room_id IS NULL${forUpdate ? " FOR UPDATE" : ""}`,
    [orgId]
  );
  return row;
}

export interface SoulWrite {
  id: string;
  orgId: string;
  roomId: string | null;
  version: number;
  markdown: string;
  fields: Record<string, unknown>;
  author: Principal;
}

export async function insertSoul(q: Queryable, soul: SoulWrite): Promise<SoulRow> {
  const [row] = await q.query<SoulRow>(
    `INSERT INTO soul (id, org_id, room_id, version, markdown, fields, updated_by_type, updated_by_id)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8) RETURNING *`,
    [soul.id, soul.orgId, soul.roomId, soul.version, soul.markdown, json(soul.fields), soul.author.type, soul.author.id]
  );
  return row!;
}

export async function updateSoul(q: Queryable, id: string, soul: Omit<SoulWrite, "id" | "orgId" | "roomId">): Promise<SoulRow> {
  const [row] = await q.query<SoulRow>(
    `UPDATE soul SET version = $2, markdown = $3, fields = $4::jsonb, updated_by_type = $5, updated_by_id = $6, updated_at = now()
      WHERE id = $1 RETURNING *`,
    [id, soul.version, soul.markdown, json(soul.fields), soul.author.type, soul.author.id]
  );
  return row!;
}

export async function deleteSoul(q: Queryable, id: string): Promise<void> {
  await q.query("DELETE FROM soul WHERE id = $1", [id]);
}

export async function insertVersion(q: Queryable, soul: SoulRow, note: string, id: string): Promise<void> {
  await q.query(
    `INSERT INTO soul_version (id, soul_id, version, markdown, fields, note, author_type, author_id)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8)`,
    [id, soul.id, soul.version, soul.markdown, json(soul.fields), note, soul.updated_by_type, soul.updated_by_id]
  );
}

export async function listVersions(q: Queryable, soulId: string, limit: number): Promise<SoulVersionRow[]> {
  return q.query<SoulVersionRow>(
    "SELECT * FROM soul_version WHERE soul_id = $1 ORDER BY version DESC LIMIT $2",
    [soulId, limit]
  );
}
