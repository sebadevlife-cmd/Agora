import { json, type Queryable } from "../../lib/db.ts";
import type { Principal } from "../../lib/principal.ts";

export interface ArtifactRow {
  id: string;
  room_id: string;
  type: string;
  title: string;
  current_revision_id: string | null;
  revision_count: number;
  created_by_type: "human" | "agent";
  created_by_id: string;
  archived_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface RevisionRow {
  id: string;
  artifact_id: string;
  number: number;
  label: string;
  content: Record<string, unknown>;
  author_type: "human" | "agent";
  author_id: string;
  note: string;
  parent_revision_id: string | null;
  restored_from_revision_id: string | null;
  created_at: Date;
}

export async function artifactTypeExists(q: Queryable, type: string): Promise<boolean> {
  return (await q.query("SELECT 1 FROM artifact_type WHERE key = $1", [type])).length > 0;
}

export async function insertArtifact(
  q: Queryable,
  artifact: { id: string; roomId: string; type: string; title: string; createdBy: Principal }
): Promise<ArtifactRow> {
  const [row] = await q.query<ArtifactRow>(
    `INSERT INTO artifact (id, room_id, type, title, created_by_type, created_by_id)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
    [artifact.id, artifact.roomId, artifact.type, artifact.title, artifact.createdBy.type, artifact.createdBy.id]
  );
  return row!;
}

export async function insertRevision(
  q: Queryable,
  revision: {
    id: string;
    artifactId: string;
    number: number;
    label: string;
    content: Record<string, unknown>;
    author: Principal;
    note: string;
    parentRevisionId: string | null;
    restoredFromRevisionId: string | null;
  }
): Promise<RevisionRow> {
  const [row] = await q.query<RevisionRow>(
    `INSERT INTO artifact_revision
       (id, artifact_id, number, label, content, author_type, author_id, note, parent_revision_id, restored_from_revision_id)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9, $10) RETURNING *`,
    [revision.id, revision.artifactId, revision.number, revision.label, json(revision.content), revision.author.type,
      revision.author.id, revision.note, revision.parentRevisionId, revision.restoredFromRevisionId]
  );
  return row!;
}

export async function setCurrentRevision(
  q: Queryable,
  artifactId: string,
  revision: { id: string; number: number },
  title?: string
): Promise<ArtifactRow> {
  const [row] = await q.query<ArtifactRow>(
    `UPDATE artifact
        SET current_revision_id = $2, revision_count = $3, title = coalesce($4, title), updated_at = now()
      WHERE id = $1 RETURNING *`,
    [artifactId, revision.id, revision.number, title ?? null]
  );
  return row!;
}

/** Siempre filtrado por sala: un id de otra sala devuelve undefined (→ 404). */
export async function findArtifact(q: Queryable, roomId: string, artifactId: string, forUpdate = false) {
  const [row] = await q.query<ArtifactRow>(
    `SELECT * FROM artifact WHERE id = $1 AND room_id = $2${forUpdate ? " FOR UPDATE" : ""}`,
    [artifactId, roomId]
  );
  return row;
}

export async function listArtifacts(q: Queryable, roomId: string): Promise<ArtifactRow[]> {
  return q.query<ArtifactRow>(
    "SELECT * FROM artifact WHERE room_id = $1 AND archived_at IS NULL ORDER BY created_at",
    [roomId]
  );
}

export async function findRevision(q: Queryable, artifactId: string, revisionId: string) {
  const [row] = await q.query<RevisionRow>(
    "SELECT * FROM artifact_revision WHERE id = $1 AND artifact_id = $2",
    [revisionId, artifactId]
  );
  return row;
}

export async function findRevisionsByIds(q: Queryable, ids: string[]): Promise<RevisionRow[]> {
  if (!ids.length) return [];
  return q.query<RevisionRow>("SELECT * FROM artifact_revision WHERE id = ANY($1::uuid[])", [ids]);
}

export async function listRevisions(q: Queryable, artifactId: string, options: { beforeNumber?: number; limit: number }) {
  return q.query<RevisionRow>(
    `SELECT * FROM artifact_revision
      WHERE artifact_id = $1 AND ($2::int IS NULL OR number < $2)
      ORDER BY number DESC LIMIT $3`,
    [artifactId, options.beforeNumber ?? null, options.limit]
  );
}
