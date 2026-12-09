import multipart from "@fastify/multipart";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { actorOf } from "../../lib/auth.ts";
import { badRequest } from "../../lib/errors.ts";
import type { ModuleContext } from "../../lib/module.ts";
import { contentDisposition } from "./storage.ts";
import { createDrive, FileTooLargeError, type Drive } from "./service.ts";
import { loadDriveSettings } from "./settings.ts";

const roomParams = z.object({ roomId: z.string() });
const fileParams = roomParams.extend({ fileId: z.string() });

const listQuery = z.object({
  folder: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(500).optional()
});

const uploadQuery = z.object({
  folder: z.string().max(200).optional(),
  messageId: z.string().uuid().optional(),
  artifactRevisionId: z.string().uuid().optional()
});

const urlQuery = z.object({ disposition: z.enum(["inline", "attachment"]).optional() });

const shareBody = z.object({
  text: z.string().max(12000).optional(),
  idempotencyKey: z.string().trim().min(1).max(200)
});

const signedQuery = z.object({
  exp: z.string().max(20),
  disposition: z.string().max(20).default("attachment"),
  sig: z.string().max(100)
});

let current: Drive | null = null;
/** Drive de la app en curso, para otros módulos (p. ej. el runtime de agentes). */
export const getDrive = (): Drive | null => current;

export async function driveRoutes(api: FastifyInstance, { db, config }: ModuleContext) {
  const drive = createDrive(db, loadDriveSettings(process.env, config.env));
  current = drive;

  await api.register(async (scope) => {
    await scope.register(multipart, { limits: { fileSize: drive.settings.maxBytes, files: 1, fields: 10, parts: 12 } });

    scope.get("/rooms/:roomId/drive/files", async (request) => {
      const { roomId } = roomParams.parse(request.params);
      const query = listQuery.parse(request.query);
      return drive.list(db, actorOf(request), roomId, query);
    });

    /** multipart/form-data con un campo "file". Carpeta y vínculos van por query string. */
    scope.post("/rooms/:roomId/drive/files", async (request, reply) => {
      const actor = actorOf(request);
      const { roomId } = roomParams.parse(request.params);
      const query = uploadQuery.parse(request.query);
      if (!request.isMultipart()) throw badRequest("multipart_required", "Subí el archivo como multipart/form-data.");
      let part;
      try {
        part = await request.file();
      } catch (error) {
        if ((error as { code?: string }).code === "FST_REQ_FILE_TOO_LARGE") throw new FileTooLargeError(drive.settings.maxBytes);
        throw error;
      }
      if (!part) throw badRequest("file_required", "Elegí un archivo para subir.");
      const field = (name: string) => {
        const value = part.fields[name];
        return value && !Array.isArray(value) && value.type === "field" ? String(value.value) : undefined;
      };
      try {
        const file = await drive.upload(
          actor,
          roomId,
          { name: part.filename, mime: part.mimetype, folder: query.folder ?? field("folder"), messageId: query.messageId, artifactRevisionId: query.artifactRevisionId },
          part.file,
          () => part.file.truncated
        );
        return reply.status(201).send({ file });
      } catch (error) {
        if ((error as { code?: string }).code === "FST_REQ_FILE_TOO_LARGE") throw new FileTooLargeError(drive.settings.maxBytes);
        throw error;
      }
    });

    scope.get("/rooms/:roomId/drive/files/:fileId", async (request) => {
      const { roomId, fileId } = fileParams.parse(request.params);
      return { file: await drive.get(db, actorOf(request), roomId, fileId) };
    });

    /** URL firmada y de vida corta para descargar o previsualizar. */
    scope.get("/rooms/:roomId/drive/files/:fileId/url", async (request) => {
      const { roomId, fileId } = fileParams.parse(request.params);
      const { disposition } = urlQuery.parse(request.query);
      return drive.downloadUrl(db, actorOf(request), roomId, fileId, disposition);
    });

    scope.get("/rooms/:roomId/drive/files/:fileId/download", async (request, reply) => {
      const { roomId, fileId } = fileParams.parse(request.params);
      const { disposition } = urlQuery.parse(request.query);
      const { url } = await drive.downloadUrl(db, actorOf(request), roomId, fileId, disposition);
      return reply.redirect(url, 302);
    });

    scope.delete("/rooms/:roomId/drive/files/:fileId", async (request, reply) => {
      const { roomId, fileId } = fileParams.parse(request.params);
      await drive.remove(actorOf(request), roomId, fileId);
      return reply.status(204).send();
    });

    /** Comparte el archivo en la conversación como mensaje con adjunto. */
    scope.post("/rooms/:roomId/drive/files/:fileId/share", async (request, reply) => {
      const { roomId, fileId } = fileParams.parse(request.params);
      const body = shareBody.parse(request.body);
      return reply.status(201).send(await drive.share(actorOf(request), roomId, fileId, body));
    });

    scope.get("/drive/download/:fileId", { config: { public: true } }, async (request, reply) => {
      const { fileId } = z.object({ fileId: z.string() }).parse(request.params);
      const query = signedQuery.parse(request.query);
      const { file, disposition, stream } = await drive.openSigned(fileId, query);
      return reply
        .header("Content-Type", file.mime)
        .header("Content-Length", String(file.size))
        .header("Content-Disposition", contentDisposition(disposition, file.name))
        .header("X-Content-Type-Options", "nosniff")
        .header("Content-Security-Policy", "sandbox; default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'")
        .header("Cache-Control", "private, max-age=60")
        .header("ETag", `"${file.sha256}"`)
        .send(stream);
    });
  });
}
