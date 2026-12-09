import type { FastifyInstance } from "fastify";
import { actorOf } from "../../lib/auth.ts";
import type { ModuleContext } from "../../lib/module.ts";
import * as service from "./service.ts";

export async function spaceRoutes(api: FastifyInstance, { db }: ModuleContext) {
  api.get("/spaces/current", async (request) => ({ space: await service.currentSpace(db, actorOf(request)) }));
  api.get("/spaces/current/directory", async (request) => service.directory(db, actorOf(request)));
}
