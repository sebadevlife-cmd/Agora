import multipart from "@fastify/multipart";
import { z } from "zod";
import { actorOf } from "../../lib/auth.ts";
import { badRequest } from "../../lib/errors.ts";
import { defineModule } from "../../lib/module.ts";
import { registerContextProvider } from "../agents/context.ts";
import * as service from "./service.ts";

const idParams = z.object({ id: z.string().uuid() });

registerContextProvider({
  name: "org-profile",
  order: 105,
  async provide({ db, actor }) {
    return service.profileSection(db, actor.orgId);
  }
});

registerContextProvider({
  name: "org-knowledge",
  order: 110,
  async provide({ db, actor, instruction }) {
    return service.knowledgeSection(db, actor.orgId, instruction);
  }
});

export default defineModule({
  name: "organization",
  order: 102,
  async routes(api, { db }) {
    api.get("/organization", async (request) => ({ organization: await service.getProfile(db, actorOf(request)) }));

    api.put("/organization", async (request) => ({ organization: await service.saveProfile(db, actorOf(request), request.body ?? {}) }));

    api.get("/org-documents", async (request) => ({ documents: await service.listDocuments(db, actorOf(request)) }));

    api.delete("/org-documents/:id", async (request, reply) => {
      const { id } = idParams.parse(request.params);
      await service.removeDocument(db, actorOf(request), id);
      return reply.status(204).send();
    });

    api.get("/org-documents/:id/file", async (request, reply) => {
      const { id } = idParams.parse(request.params);
      const file = await service.readFileDocument(db, actorOf(request), id);
      return reply.header("content-type", file.mime).header("content-disposition", `attachment; filename="${encodeURIComponent(file.name)}"`).send(file.data);
    });

    await api.register(async (scope) => {
      await scope.register(multipart, { limits: { fileSize: 8 * 1024 * 1024, files: 1, fields: 4, parts: 6 } });
      scope.post("/org-documents", async (request, reply) => {
        const actor = actorOf(request);
        if (!request.isMultipart()) {
          const document = await service.addText(db, actor, request.body ?? {});
          return reply.status(201).send({ document });
        }
        let part;
        try {
          part = await request.file();
        } catch (error) {
          if ((error as { code?: string }).code === "FST_REQ_FILE_TOO_LARGE") throw badRequest("file_too_large", "El archivo supera los 8 MB.");
          throw error;
        }
        if (!part) throw badRequest("file_required", "Elegí un archivo para subir.");
        const titleField = part.fields.title;
        const title = titleField && !Array.isArray(titleField) && titleField.type === "field" ? String(titleField.value) : undefined;
        const data = await part.toBuffer();
        if (part.file.truncated) throw badRequest("file_too_large", "El archivo supera los 8 MB.");
        const document = await service.addFile(db, actor, { name: part.filename, mime: part.mimetype, data }, title);
        return reply.status(201).send({ document });
      });
    });
  }
});
