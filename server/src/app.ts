import cookie from "@fastify/cookie";
import Fastify, { type FastifyError, type FastifyInstance, type FastifyServerOptions } from "fastify";
import { z } from "zod";
import { authHook } from "./lib/auth.ts";
import type { Config } from "./lib/config.ts";
import type { Db } from "./lib/db.ts";
import { EventDispatcher } from "./lib/dispatcher.ts";
import { AppError } from "./lib/errors.ts";
import type { AgoraModule, ModuleContext } from "./lib/module.ts";
import { loadModules } from "./lib/modules.ts";

z.config(z.locales.es());

declare module "fastify" {
  interface FastifyInstance {
    agora: ModuleContext;
  }
}

export interface BuildAppOptions {
  config: Config;
  db: Db;
  /** Por defecto se descubren todos los módulos de src/modules. */
  modules?: AgoraModule[];
  logger?: FastifyServerOptions["logger"];
}

const statusMessages: Record<number, string> = {
  400: "La solicitud no es válida.",
  401: "Iniciá sesión para continuar.",
  403: "No tenés permiso para hacer esto.",
  404: "No encontramos lo que buscás.",
  405: "Método no permitido.",
  413: "El contenido es demasiado grande.",
  415: "Enviá el cuerpo como JSON.",
  429: "Demasiadas solicitudes. Probá de nuevo en un momento."
};

export async function buildApp(options: BuildAppOptions): Promise<FastifyInstance> {
  const { config, db } = options;
  const app = Fastify({
    logger: options.logger ?? (config.env === "test" ? false : { level: config.logLevel }),
    bodyLimit: 2 * 1024 * 1024,
    trustProxy: config.env === "production"
  });

  const dispatcher = new EventDispatcher(db, {
    pollMs: config.outboxPollMs,
    onError: (error) => app.log.error({ err: error }, "Fallo en el despachador de eventos")
  });
  const modules = options.modules ?? (await loadModules());
  const ctx: ModuleContext = { config, db, dispatcher, modules };
  app.decorate("agora", ctx);
  app.decorateRequest("auth", null);

  await app.register(cookie);

  app.setErrorHandler((error: FastifyError | AppError | z.ZodError, request, reply) => {
    if (error instanceof AppError) {
      return reply.status(error.statusCode).send({
        error: { code: error.code, message: error.message, ...(error.details ? { details: error.details } : {}) }
      });
    }
    if (error instanceof z.ZodError) {
      return reply.status(400).send({
        error: {
          code: "validation_error",
          message: "Revisá los datos enviados.",
          details: { issues: error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message })) }
        }
      });
    }
    const status = "statusCode" in error && error.statusCode ? error.statusCode : 500;
    if (status < 500) {
      return reply.status(status).send({
        error: { code: "code" in error && error.code ? error.code : "bad_request", message: statusMessages[status] ?? statusMessages[400] }
      });
    }
    request.log.error({ err: error }, "Error no controlado");
    return reply.status(500).send({
      error: { code: "internal_error", message: "Algo salió mal. Probá de nuevo en un momento." }
    });
  });

  app.setNotFoundHandler((_request, reply) =>
    reply.status(404).send({ error: { code: "route_not_found", message: "La ruta no existe." } })
  );

  app.get("/health", async () => ({ ok: true, db: db.kind }));

  await app.register(
    async (api) => {
      api.addHook("onRequest", authHook(db));
      for (const module of modules) await module.routes?.(api, ctx);
    },
    { prefix: "/api/v1" }
  );

  app.addHook("onReady", () => dispatcher.start());
  app.addHook("onClose", () => dispatcher.stop());
  return app;
}
