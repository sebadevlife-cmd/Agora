import { requireRoomAccess } from "../../lib/access.ts";
import { isUuid, type Db, type Queryable } from "../../lib/db.ts";
import { badRequest, conflict, notFound } from "../../lib/errors.ts";
import { newId } from "../../lib/ids.ts";
import { emit } from "../../lib/outbox.ts";
import type { Actor, Principal } from "../../lib/principal.ts";
import { validateContent } from "./content.ts";
import { ArtifactEvents } from "./events.ts";
import * as repo from "./repo.ts";

export interface RevisionDto {
  id: string;
  artifactId: string;
  number: number;
  label: string;
  content: Record<string, unknown>;
  author: Principal;
  note: string;
  parentRevisionId: string | null;
  restoredFromRevisionId: string | null;
  createdAt: string;
}

export interface ArtifactDto {
  id: string;
  roomId: string;
  type: string;
  title: string;
  currentRevisionId: string | null;
  revisionCount: number;
  createdBy: Principal;
  createdAt: string;
  updatedAt: string;
  currentRevision?: RevisionDto;
}

export const revisionLabel = (number: number): string => `v1.${number - 1}`;

export const toRevisionDto = (row: repo.RevisionRow): RevisionDto => ({
  id: row.id,
  artifactId: row.artifact_id,
  number: row.number,
  label: row.label,
  content: row.content,
  author: { type: row.author_type, id: row.author_id },
  note: row.note,
  parentRevisionId: row.parent_revision_id,
  restoredFromRevisionId: row.restored_from_revision_id,
  createdAt: new Date(row.created_at).toISOString()
});

export const toArtifactDto = (row: repo.ArtifactRow, current?: repo.RevisionRow): ArtifactDto => ({
  id: row.id,
  roomId: row.room_id,
  type: row.type,
  title: row.title,
  currentRevisionId: row.current_revision_id,
  revisionCount: row.revision_count,
  createdBy: { type: row.created_by_type, id: row.created_by_id },
  createdAt: new Date(row.created_at).toISOString(),
  updatedAt: new Date(row.updated_at).toISOString(),
  ...(current ? { currentRevision: toRevisionDto(current) } : {})
});

const artifactNotFound = () => notFound("No encontramos la pieza.");
const revisionNotFound = () => notFound("No encontramos esa versión de la pieza.");

async function loadArtifact(q: Queryable, roomId: string, artifactId: string, forUpdate = false) {
  if (!isUuid(artifactId)) throw artifactNotFound();
  const artifact = await repo.findArtifact(q, roomId, artifactId, forUpdate);
  if (!artifact) throw artifactNotFound();
  return artifact;
}

async function withCurrent(q: Queryable, rows: repo.ArtifactRow[]): Promise<ArtifactDto[]> {
  const revisions = await repo.findRevisionsByIds(q, rows.flatMap((row) => (row.current_revision_id ? [row.current_revision_id] : [])));
  const byId = new Map(revisions.map((revision) => [revision.id, revision]));
  return rows.map((row) => toArtifactDto(row, row.current_revision_id ? byId.get(row.current_revision_id) : undefined));
}

export interface CreateArtifactInput {
  type: string;
  title: string;
  content: unknown;
  note?: string;
}

export async function createArtifact(db: Db, actor: Actor, roomId: string, input: CreateArtifactInput) {
  return db.tx(async (q) => {
    const { room } = await requireRoomAccess(q, actor, roomId, "write");
    if (!(await repo.artifactTypeExists(q, input.type))) {
      throw badRequest("invalid_artifact_type", "Ese tipo de pieza no existe.");
    }
    const content = validateContent(input.type, input.content);
    const artifact = await repo.insertArtifact(q, {
      id: newId(),
      roomId: room.id,
      type: input.type,
      title: input.title,
      createdBy: actor.principal
    });
    const revision = await repo.insertRevision(q, {
      id: newId(),
      artifactId: artifact.id,
      number: 1,
      label: revisionLabel(1),
      content,
      author: actor.principal,
      note: input.note ?? "Primera versión",
      parentRevisionId: null,
      restoredFromRevisionId: null
    });
    const dto = toArtifactDto(await repo.setCurrentRevision(q, artifact.id, revision), revision);
    await emit(q, { orgId: actor.orgId, roomId: room.id, type: ArtifactEvents.created, payload: { artifact: dto }, actor: actor.principal });
    return dto;
  });
}

export async function listArtifacts(q: Queryable, actor: Actor, roomId: string): Promise<ArtifactDto[]> {
  const { room } = await requireRoomAccess(q, actor, roomId);
  return withCurrent(q, await repo.listArtifacts(q, room.id));
}

export async function getArtifact(q: Queryable, actor: Actor, roomId: string, artifactId: string): Promise<ArtifactDto> {
  const { room } = await requireRoomAccess(q, actor, roomId);
  const [dto] = await withCurrent(q, [await loadArtifact(q, room.id, artifactId)]);
  return dto!;
}

export async function listRevisions(
  q: Queryable,
  actor: Actor,
  roomId: string,
  artifactId: string,
  options: { beforeNumber?: number; limit?: number } = {}
) {
  const { room } = await requireRoomAccess(q, actor, roomId);
  const artifact = await loadArtifact(q, room.id, artifactId);
  const limit = options.limit ?? 50;
  const rows = await repo.listRevisions(q, artifact.id, { beforeNumber: options.beforeNumber, limit: limit + 1 });
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    revisions: page.map(toRevisionDto),
    nextCursor: rows.length > limit && last ? String(last.number) : null
  };
}

export async function getRevision(q: Queryable, actor: Actor, roomId: string, artifactId: string, revisionId: string) {
  const { room } = await requireRoomAccess(q, actor, roomId);
  const artifact = await loadArtifact(q, room.id, artifactId);
  if (!isUuid(revisionId)) throw revisionNotFound();
  const revision = await repo.findRevision(q, artifact.id, revisionId);
  if (!revision) throw revisionNotFound();
  return toRevisionDto(revision);
}

interface AppendInput {
  baseRevisionId: string | null | undefined;
  content: Record<string, unknown>;
  note: string;
  title?: string;
  restoredFromRevisionId?: string;
}

async function appendRevision(q: Queryable, actor: Actor, roomId: string, artifact: repo.ArtifactRow, input: AppendInput) {
  if (input.baseRevisionId !== undefined && input.baseRevisionId !== artifact.current_revision_id) {
    const current = artifact.current_revision_id ? await repo.findRevision(q, artifact.id, artifact.current_revision_id) : undefined;
    throw conflict("revision_conflict", "La pieza cambió mientras la editabas. Revisá la última versión y volvé a intentar.", {
      baseRevisionId: input.baseRevisionId,
      currentRevision: current ? toRevisionDto(current) : null
    });
  }
  const number = artifact.revision_count + 1;
  const revision = await repo.insertRevision(q, {
    id: newId(),
    artifactId: artifact.id,
    number,
    label: revisionLabel(number),
    content: input.content,
    author: actor.principal,
    note: input.note,
    parentRevisionId: artifact.current_revision_id,
    restoredFromRevisionId: input.restoredFromRevisionId ?? null
  });
  const updated = toArtifactDto(await repo.setCurrentRevision(q, artifact.id, revision, input.title));
  const dto = toRevisionDto(revision);
  await emit(q, {
    orgId: actor.orgId,
    roomId,
    type: ArtifactEvents.revisionCreated,
    payload: { artifact: updated, revision: dto },
    actor: actor.principal
  });
  return { artifact: updated, revision: dto };
}

export interface CreateRevisionInput {
  baseRevisionId: string | null;
  content: unknown;
  note?: string;
  title?: string;
}

/** Concurrencia optimista: baseRevisionId debe ser la revisión vigente o responde 409. */
export async function createRevision(db: Db, actor: Actor, roomId: string, artifactId: string, input: CreateRevisionInput) {
  return db.tx(async (q) => {
    const { room } = await requireRoomAccess(q, actor, roomId, "write");
    const artifact = await loadArtifact(q, room.id, artifactId, true);
    return appendRevision(q, actor, room.id, artifact, {
      baseRevisionId: input.baseRevisionId,
      content: validateContent(artifact.type, input.content),
      note: input.note ?? "Edición de la pieza",
      title: input.title
    });
  });
}

/** Restaurar nunca reescribe la historia: crea una revisión nueva con el contenido elegido. */
export async function restoreRevision(
  db: Db,
  actor: Actor,
  roomId: string,
  artifactId: string,
  revisionId: string,
  input: { baseRevisionId?: string | null; note?: string } = {}
) {
  return db.tx(async (q) => {
    const { room } = await requireRoomAccess(q, actor, roomId, "write");
    const artifact = await loadArtifact(q, room.id, artifactId, true);
    if (!isUuid(revisionId)) throw revisionNotFound();
    const source = await repo.findRevision(q, artifact.id, revisionId);
    if (!source) throw revisionNotFound();
    return appendRevision(q, actor, room.id, artifact, {
      baseRevisionId: input.baseRevisionId,
      content: source.content,
      note: input.note ?? `Restauración de ${source.label}`,
      restoredFromRevisionId: source.id
    });
  });
}

export async function artifactsSnapshot(q: Queryable, roomId: string) {
  return { artifacts: await withCurrent(q, await repo.listArtifacts(q, roomId)) };
}
