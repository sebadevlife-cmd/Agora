import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { actorOf } from "../../lib/auth.ts";
import { badRequest } from "../../lib/errors.ts";
import type { ModuleContext } from "../../lib/module.ts";
import * as service from "./service.ts";

const roomParams = z.object({ roomId: z.string() });

const listQuery = z.object({
  before: z.string().regex(/^\d{1,19}$/).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional()
});

const idempotencyKey = z.string().trim().min(1).max(200);

// fileId tiene que ser un archivo de Drive de la sala; el servicio toma nombre, tipo y tamaño de Drive.
const attachment = z.looseObject({
  name: z.string().trim().min(1).max(200),
  mimeType: z.string().max(100).optional(),
  size: z.number().int().nonnegative().optional(),
  fileId: z.string().max(100).optional(),
  url: z.string().url().max(2000).optional()
});

const postBody = z.object({
  text: z.string().max(12000).optional(),
  replyTo: z.string().uuid().nullable().optional(),
  attachments: z.array(attachment).max(10).optional(),
  artifactRevisionId: z.string().uuid().nullable().optional(),
  idempotencyKey: idempotencyKey.optional()
});

export async function messageRoutes(api: FastifyInstance, { db }: ModuleContext) {
  api.get("/rooms/:roomId/messages", async (request) => {
    const { roomId } = roomParams.parse(request.params);
    const query = listQuery.parse(request.query);
    return service.listMessages(db, actorOf(request), roomId, query);
  });

  api.post("/rooms/:roomId/messages", async (request, reply) => {
    const { roomId } = roomParams.parse(request.params);
    const body = postBody.parse(request.body);
    const header = request.headers["idempotency-key"];
    const key = idempotencyKey.safeParse(typeof header === "string" ? header : body.idempotencyKey);
    if (!key.success) {
      throw badRequest("idempotency_key_required", "Enviá una clave de idempotencia (encabezado Idempotency-Key).");
    }
    const result = await service.postMessage(db, actorOf(request), roomId, { ...body, idempotencyKey: key.data });
    if (!result.created) reply.header("Idempotent-Replayed", "true");
    return reply.status(result.created ? 201 : 200).send({ message: result.message });
  });
}
