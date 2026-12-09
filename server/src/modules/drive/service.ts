import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { canDo, requireRoomAccess } from "../../lib/access.ts";
import { isUuid, type Db, type Queryable } from "../../lib/db.ts";
import { AppError, badRequest, forbidden, notFound } from "../../lib/errors.ts";
import { newId } from "../../lib/ids.ts";
import { emit } from "../../lib/outbox.ts";
import { samePrincipal, type Actor, type Principal } from "../../lib/principal.ts";
import * as messages from "../messages/service.ts";
import { DriveEvents } from "./events.ts";
import * as repo from "./repo.ts";
import type { DriveSettings } from "./settings.ts";
import { createStorage, storageKey, type StorageDriver } from "./storage.ts";

export interface DriveFileDto {
  id: string;
  roomId: string;
  folder: string;
  name: string;
  mime: string;
  size: number;
  sha256: string;
  uploadedBy: Principal;
  messageId: string | null;
  artifactRevisionId: string | null;
  createdAt: string;
}

/** Forma con la que un mensaje adjunta un archivo de Drive. */
export interface DriveAttachment {
  kind: "drive_file";
  fileId: string;
  name: string;
  mimeType: string;
  size: number;
}

export const toFileDto = (row: repo.DriveFileRow): DriveFileDto => ({
  id: row.id,
  roomId: row.room_id,
  folder: row.folder,
  name: row.name,
  mime: row.mime,
  size: Number(row.size),
  sha256: row.sha256,
  uploadedBy: { type: row.uploaded_by_type, id: row.uploaded_by_id },
  messageId: row.message_id,
  artifactRevisionId: row.artifact_revision_id,
  createdAt: new Date(row.created_at).toISOString()
});

export const toAttachment = (file: Pick<DriveFileDto, "id" | "name" | "mime" | "size">): DriveAttachment => ({
  kind: "drive_file",
  fileId: file.id,
  name: file.name,
  mimeType: file.mime,
  size: file.size
});

const fileNotFound = () => notFound("No encontramos el archivo.");

const INLINE_TYPES = /^(image\/(png|jpeg|gif|webp|avif)|application\/pdf|audio\/[\w.+-]+|video\/[\w.+-]+|text\/plain)$/;

export function cleanName(name: string): string {
  const base = name.replace(/\\/g, "/").split("/").pop() ?? "";
  // Sin caracteres de control ni separadores; 200 como máximo conservando la extensión.
  const clean = base.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  if (!clean || clean === "." || clean === "..") throw badRequest("invalid_file_name", "El archivo necesita un nombre.");
  if (clean.length <= 200) return clean;
  const dot = clean.lastIndexOf(".");
  const ext = dot > 0 && clean.length - dot <= 12 ? clean.slice(dot) : "";
  return clean.slice(0, 200 - ext.length) + ext;
}

export function cleanFolder(folder: string | undefined): string {
  const parts = (folder ?? "").split("/").map((part) => part.trim()).filter(Boolean);
  if (parts.some((part) => part === "." || part === ".." || /[\u0000-\u001f\\]/.test(part))) {
    throw badRequest("invalid_folder", "La carpeta no es válida.");
  }
  const value = parts.join("/");
  if (value.length > 200) throw badRequest("invalid_folder", "El nombre de la carpeta es demasiado largo.");
  return value;
}

export function cleanMime(mime: string | undefined): string {
  const value = (mime ?? "").toLowerCase().split(";")[0]!.trim();
  return /^[a-z0-9][\w.+-]*\/[\w.+-]+$/.test(value) && value.length <= 120 ? value : "application/octet-stream";
}

export interface UploadInput {
  name: string;
  mime?: string;
  folder?: string;
  messageId?: string | null;
  artifactRevisionId?: string | null;
}

export interface SignedUrl {
  url: string;
  expiresAt: string;
}

export class FileTooLargeError extends AppError {
  constructor(maxBytes: number) {
    super(413, "file_too_large", `El archivo supera el máximo de ${Math.round(maxBytes / 1024 / 1024)} MB.`);
  }
}

export interface Drive {
  readonly settings: DriveSettings;
  readonly storage: StorageDriver;
  /** Sube un archivo desde un stream. truncated() avisa si el parser cortó por tamaño. */
  upload(actor: Actor, roomId: string, input: UploadInput, source: Readable, truncated?: () => boolean): Promise<DriveFileDto>;
  /** Para el runtime de agentes: guarda un contenido generado como archivo de la sala. */
  saveBuffer(actor: Actor, roomId: string, input: UploadInput, data: Buffer): Promise<DriveFileDto>;
  list(q: Queryable, actor: Actor, roomId: string, options?: { folder?: string; limit?: number }): Promise<{ files: DriveFileDto[]; folders: Array<{ folder: string; count: number }> }>;
  get(q: Queryable, actor: Actor, roomId: string, fileId: string): Promise<DriveFileDto>;
  remove(actor: Actor, roomId: string, fileId: string): Promise<void>;
  share(actor: Actor, roomId: string, fileId: string, input: { idempotencyKey: string; text?: string }): Promise<{ message: messages.MessageDto; file: DriveFileDto }>;
  downloadUrl(q: Queryable, actor: Actor, roomId: string, fileId: string, disposition?: "inline" | "attachment", now?: number): Promise<SignedUrl>;
  /** Verifica la firma de /drive/download y devuelve el archivo listo para servir. */
  openSigned(fileId: string, query: { exp: string; disposition: string; sig: string }, now?: number): Promise<{ file: DriveFileDto; disposition: "inline" | "attachment"; stream: Readable }>;
}

export function createDrive(db: Db, settings: DriveSettings, storage: StorageDriver = createStorage(settings)): Drive {
  const sign = (fileId: string, exp: number, disposition: string) =>
    createHmac("sha256", settings.urlSecret).update(`${fileId}.${exp}.${disposition}`).digest("base64url");

  const dispositionFor = (mime: string, wanted: "inline" | "attachment") =>
    wanted === "inline" && INLINE_TYPES.test(mime) ? "inline" : "attachment";

  async function validateLinks(q: Queryable, roomId: string, input: UploadInput) {
    if (input.messageId && (!isUuid(input.messageId) || !(await repo.messageInRoom(q, roomId, input.messageId)))) {
      throw badRequest("invalid_message", "Ese mensaje no pertenece a esta sala.");
    }
    if (input.artifactRevisionId && (!isUuid(input.artifactRevisionId) || !(await repo.revisionInRoom(q, roomId, input.artifactRevisionId)))) {
      throw badRequest("invalid_revision", "Esa versión no pertenece a una pieza de esta sala.");
    }
  }

  async function store(actor: Actor, roomId: string, input: UploadInput, write: (path: string) => Promise<void>, truncated?: () => boolean) {
    const name = cleanName(input.name);
    const folder = cleanFolder(input.folder);
    const mime = cleanMime(input.mime);
    const { room } = await requireRoomAccess(db, actor, roomId, "write");
    await validateLinks(db, room.id, input);

    const dir = await mkdtemp(join(tmpdir(), "agora-drive-"));
    const tmp = join(dir, "upload");
    const id = newId();
    const key = storageKey(actor.orgId, room.id, id);
    let stored = false;
    try {
      await write(tmp);
      if (truncated?.()) throw new FileTooLargeError(settings.maxBytes);
      const { size, sha256 } = await digest(tmp);
      if (size > settings.maxBytes) throw new FileTooLargeError(settings.maxBytes);
      await storage.putFile(key, tmp, { mime, size });
      stored = true;
      return await db.tx(async (q) => {
        await requireRoomAccess(q, actor, room.id, "write");
        const row = await repo.insertFile(q, {
          id, orgId: actor.orgId, roomId: room.id, folder, name, mime, size, sha256,
          driver: storage.kind, storageKey: key, uploadedBy: actor.principal,
          messageId: input.messageId ?? null, artifactRevisionId: input.artifactRevisionId ?? null
        });
        const file = toFileDto(row);
        await emit(q, { orgId: actor.orgId, roomId: room.id, type: DriveEvents.fileAdded, payload: { file }, actor: actor.principal });
        return file;
      });
    } catch (error) {
      if (stored) await storage.remove(key).catch(() => undefined);
      throw error;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  async function loadFile(q: Queryable, roomId: string, fileId: string, forUpdate = false) {
    if (!isUuid(fileId)) throw fileNotFound();
    const row = await repo.findFile(q, roomId, fileId, forUpdate);
    if (!row) throw fileNotFound();
    return row;
  }

  const drive: Drive = {
    settings,
    storage,

    upload(actor, roomId, input, source, truncated) {
      return store(actor, roomId, input, (path) => pipeline(source, createWriteStream(path)), truncated);
    },

    saveBuffer(actor, roomId, input, data) {
      if (data.length > settings.maxBytes) throw new FileTooLargeError(settings.maxBytes);
      return store(actor, roomId, input, (path) => writeFile(path, data));
    },

    async list(q, actor, roomId, options = {}) {
      const { room } = await requireRoomAccess(q, actor, roomId);
      const folder = options.folder === undefined ? undefined : cleanFolder(options.folder);
      const [files, folders] = await Promise.all([
        repo.listFiles(q, room.id, { folder, limit: options.limit ?? 200 }),
        repo.listFolders(q, room.id)
      ]);
      return { files: files.map(toFileDto), folders };
    },

    async get(q, actor, roomId, fileId) {
      const { room } = await requireRoomAccess(q, actor, roomId);
      return toFileDto(await loadFile(q, room.id, fileId));
    },

    async remove(actor, roomId, fileId) {
      const key = await db.tx(async (q) => {
        const { room, role } = await requireRoomAccess(q, actor, roomId, "write");
        const row = await loadFile(q, room.id, fileId, true);
        const uploader = samePrincipal({ type: row.uploaded_by_type, id: row.uploaded_by_id }, actor.principal);
        if (!uploader && !canDo(role, "manage")) throw forbidden("Sólo quien subió el archivo o quien es dueño de la sala puede borrarlo.");
        await repo.markDeleted(q, row.id);
        await emit(q, { orgId: actor.orgId, roomId: room.id, type: DriveEvents.fileRemoved, payload: { fileId: row.id }, actor: actor.principal });
        return row.storage_key;
      });
      await storage.remove(key).catch(() => undefined);
    },

    async share(actor, roomId, fileId, input) {
      const file = await drive.get(db, actor, roomId, fileId);
      const { message } = await messages.postMessage(db, actor, roomId, {
        idempotencyKey: input.idempotencyKey,
        text: input.text ?? "",
        attachments: [toAttachment(file)]
      });
      return { message, file: await drive.get(db, actor, roomId, fileId) };
    },

    async downloadUrl(q, actor, roomId, fileId, disposition = "attachment", now = Date.now()) {
      const file = await drive.get(q, actor, roomId, fileId);
      const row = await loadFile(q, file.roomId, file.id);
      const mode = dispositionFor(file.mime, disposition);
      const exp = Math.floor(now / 1000) + settings.urlTtlSeconds;
      const expiresAt = new Date(exp * 1000).toISOString();
      const presigned = await storage.presignDownload(row.storage_key, {
        expiresInSeconds: settings.urlTtlSeconds, filename: file.name, mime: file.mime, disposition: mode
      });
      if (presigned) return { url: presigned, expiresAt };
      const query = new URLSearchParams({ exp: String(exp), disposition: mode, sig: sign(file.id, exp, mode) });
      return { url: `/api/v1/drive/download/${file.id}?${query}`, expiresAt };
    },

    async openSigned(fileId, query, now = Date.now()) {
      const exp = Number(query.exp);
      const disposition = query.disposition === "inline" ? "inline" : "attachment";
      const expected = Buffer.from(sign(fileId, exp, disposition));
      const given = Buffer.from(query.sig);
      const valid = Number.isInteger(exp) && given.length === expected.length && timingSafeEqual(given, expected);
      if (!valid) throw new AppError(403, "invalid_signature", "El enlace de descarga no es válido.");
      if (exp * 1000 <= now) throw new AppError(410, "link_expired", "El enlace de descarga venció. Pedí uno nuevo desde la sala.");
      const row = isUuid(fileId) ? await repo.findLiveFile(db, fileId) : undefined;
      if (!row) throw fileNotFound();
      return { file: toFileDto(row), disposition, stream: await storage.read(row.storage_key) };
    }
  };
  return drive;
}

async function digest(path: string): Promise<{ size: number; sha256: string }> {
  const hash = createHash("sha256");
  let size = 0;
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk as Buffer);
    size += (chunk as Buffer).length;
  }
  return { size, sha256: hash.digest("hex") };
}

export async function driveSnapshot(q: Queryable, roomId: string) {
  return { drive: { files: (await repo.listFiles(q, roomId, { limit: 100 })).map(toFileDto) } };
}
