import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { z } from "zod";
import { serverRoot } from "../../lib/config.ts";
import type { Db, Queryable } from "../../lib/db.ts";
import { badRequest, forbidden, notFound } from "../../lib/errors.ts";
import { newId } from "../../lib/ids.ts";
import type { Actor } from "../../lib/principal.ts";
import { searchKnowledge } from "../agents/context.ts";
import type { ContextSection } from "../agents/context.ts";

const NAME_MAX = 120;
const BODY_MAX = 80_000;
const FILE_MAX = 8 * 1024 * 1024;

const textBody = z.object({
  title: z.string().trim().min(1).max(200),
  body: z.string().trim().min(1).max(BODY_MAX)
});

const profileBody = z.object({
  name: z.string().trim().min(1).max(NAME_MAX),
  summary: z.string().trim().max(1000).default("")
});

export interface OrgProfile {
  id: string;
  name: string;
  summary: string;
}

export interface OrgDocument {
  id: string;
  title: string;
  kind: "text" | "file";
  fileName: string | null;
  mime: string | null;
  size: number;
  excerpt: string;
  createdAt: string;
}

interface DocRow {
  id: string;
  org_id: string;
  title: string;
  kind: "text" | "file";
  body: string;
  file_name: string | null;
  mime: string | null;
  size: number;
  storage_key: string | null;
  created_at: Date;
}

const TEXT_FILE = /^(text\/|application\/(json|xml|csv|markdown))|\.(txt|md|markdown|csv|json)$/i;

export async function requireOrgAdmin(q: Queryable, actor: Actor) {
  if (actor.principal.type !== "human") throw forbidden("Sólo una persona administradora puede editar la empresa.");
  const [row] = await q.query<{ org_role: string }>(
    "SELECT org_role FROM app_user WHERE id = $1 AND org_id = $2 AND disabled_at IS NULL",
    [actor.principal.id, actor.orgId]
  );
  if (row?.org_role !== "admin") throw forbidden("Sólo la administración de la organización puede editar la empresa.");
}

export async function getProfile(q: Queryable, actor: Actor): Promise<OrgProfile> {
  await requireOrgAdmin(q, actor);
  const [row] = await q.query<{ id: string; name: string; summary: string }>(
    "SELECT id, name, summary FROM organization WHERE id = $1",
    [actor.orgId]
  );
  if (!row) throw notFound("No encontramos la organización.");
  return row;
}

export async function saveProfile(q: Queryable, actor: Actor, input: unknown): Promise<OrgProfile> {
  await requireOrgAdmin(q, actor);
  const body = profileBody.parse(input);
  const [row] = await q.query<{ id: string; name: string; summary: string }>(
    "UPDATE organization SET name = $2, summary = $3 WHERE id = $1 RETURNING id, name, summary",
    [actor.orgId, body.name, body.summary]
  );
  if (!row) throw notFound("No encontramos la organización.");
  return row;
}

const toDto = (row: DocRow): OrgDocument => ({
  id: row.id,
  title: row.title,
  kind: row.kind,
  fileName: row.file_name,
  mime: row.mime,
  size: Number(row.size),
  excerpt: row.body.slice(0, 280),
  createdAt: new Date(row.created_at).toISOString()
});

export async function listDocuments(q: Queryable, actor: Actor): Promise<OrgDocument[]> {
  await requireOrgAdmin(q, actor);
  const rows = await q.query<DocRow>(
    "SELECT * FROM org_document WHERE org_id = $1 ORDER BY created_at DESC LIMIT 200",
    [actor.orgId]
  );
  return rows.map(toDto);
}

export async function addText(q: Queryable, actor: Actor, input: unknown): Promise<OrgDocument> {
  await requireOrgAdmin(q, actor);
  const body = textBody.parse(input);
  const [row] = await q.query<DocRow>(
    `INSERT INTO org_document (id, org_id, title, kind, body, size, created_by_type, created_by_id)
     VALUES ($1, $2, $3, 'text', $4, $5, $6, $7) RETURNING *`,
    [newId(), actor.orgId, body.title, body.body, Buffer.byteLength(body.body), actor.principal.type, actor.principal.id]
  );
  return toDto(row!);
}

function filePath(key: string): string {
  const root = resolve(serverRoot, ".data", "org-docs");
  const target = resolve(root, ...key.split("/"));
  if (!target.startsWith(root + sep)) throw badRequest("invalid_file", "El archivo no es válido.");
  return target;
}

function readableText(name: string, mime: string, data: Buffer): string {
  const textual = TEXT_FILE.test(mime) || TEXT_FILE.test(name);
  if (!textual) return "";
  return data.toString("utf8").replace(/\u0000/g, "").trim().slice(0, BODY_MAX);
}

export async function addFile(q: Queryable, actor: Actor, file: { name: string; mime: string; data: Buffer }, title?: string): Promise<OrgDocument> {
  await requireOrgAdmin(q, actor);
  if (!file.data.length) throw badRequest("file_required", "Elegí un archivo para subir.");
  if (file.data.length > FILE_MAX) throw badRequest("file_too_large", "El archivo supera los 8 MB.");
  const name = file.name.replace(/\\/g, "/").split("/").pop()?.replace(/[\u0000-\u001f\u007f]/g, "").trim() || "documento";
  const id = newId();
  const key = `${actor.orgId}/${id}`;
  const path = filePath(key);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, file.data);
  const body = readableText(name, file.mime, file.data);
  try {
    const [row] = await q.query<DocRow>(
      `INSERT INTO org_document (id, org_id, title, kind, body, file_name, mime, size, storage_key, created_by_type, created_by_id)
       VALUES ($1, $2, $3, 'file', $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
      [id, actor.orgId, (title?.trim() || name).slice(0, 200), body, name, file.mime.slice(0, 120), file.data.length, key, actor.principal.type, actor.principal.id]
    );
    return toDto(row!);
  } catch (error) {
    await rm(path, { force: true });
    throw error;
  }
}

export async function removeDocument(q: Queryable, actor: Actor, id: string): Promise<void> {
  await requireOrgAdmin(q, actor);
  const [row] = await q.query<DocRow>("DELETE FROM org_document WHERE id = $1 AND org_id = $2 RETURNING *", [id, actor.orgId]);
  if (!row) throw notFound("No encontramos ese documento.");
  if (row.storage_key) await rm(filePath(row.storage_key), { force: true });
}

export async function readFileDocument(q: Queryable, actor: Actor, id: string): Promise<{ name: string; mime: string; data: Buffer }> {
  await requireOrgAdmin(q, actor);
  const [row] = await q.query<DocRow>("SELECT * FROM org_document WHERE id = $1 AND org_id = $2", [id, actor.orgId]);
  if (!row?.storage_key) throw notFound("No encontramos ese documento.");
  return { name: row.file_name || row.title, mime: row.mime || "application/octet-stream", data: await readFile(filePath(row.storage_key)) };
}

/** Perfil de la empresa (nombre y qué hace) que ven todos los agentes en cada respuesta. */
export async function profileSection(q: Queryable, orgId: string): Promise<ContextSection | null> {
  const [row] = await q.query<{ name: string; summary: string | null }>(
    "SELECT name, summary FROM organization WHERE id = $1",
    [orgId]
  );
  if (!row || (!row.name?.trim() && !row.summary?.trim())) return null;
  const lines = [row.name?.trim() ? `Nombre: ${row.name.trim()}` : ""];
  if (row.summary?.trim()) lines.push(`Qué hace: ${row.summary.trim()}`);
  return {
    key: "org-profile",
    title: "Empresa",
    content: lines.filter(Boolean).join("\n"),
    data: { name: row.name.trim(), summary: row.summary?.trim() ?? "" }
  };
}

/** Búsqueda en el conocimiento de la empresa: perfil y documentos cargados. */
export async function searchOrgKnowledge(q: Queryable, orgId: string, query: string, limit = 5) {
  const [row] = await q.query<{ name: string; summary: string | null }>(
    "SELECT name, summary FROM organization WHERE id = $1",
    [orgId]
  );
  const rows = await q.query<Pick<DocRow, "id" | "title" | "body">>(
    "SELECT id, title, body FROM org_document WHERE org_id = $1 ORDER BY created_at DESC LIMIT 200",
    [orgId]
  );
  const items = [
    ...(row && row.summary?.trim() ? [{
      id: "org-profile",
      title: `Empresa: ${row.name}`,
      kind: "text" as const,
      content: `${row.name}. ${row.summary.trim()}`
    }] : []),
    ...rows.map((doc) => ({ id: doc.id, title: doc.title, kind: "text" as const, content: doc.body }))
  ];
  return searchKnowledge(items, query, limit);
}

/** Fragmentos del material de la empresa que coinciden con lo que se está preguntando. */
export async function knowledgeSection(q: Queryable, orgId: string, instruction: string): Promise<ContextSection | null> {
  const rows = await q.query<Pick<DocRow, "id" | "title" | "body">>(
    "SELECT id, title, body FROM org_document WHERE org_id = $1 ORDER BY created_at DESC LIMIT 200",
    [orgId]
  );
  if (!rows.length) return null;
  const hits = searchKnowledge(rows.map((row) => ({ id: row.id, title: row.title, kind: "text" as const, content: row.body })), instruction, 4);
  if (!hits.length) return null;
  return {
    key: "org-knowledge",
    title: "Conocimiento de la empresa",
    content: hits.map((hit) => `- ${hit.title}: ${hit.snippet}`).join("\n"),
    data: hits
  };
}
