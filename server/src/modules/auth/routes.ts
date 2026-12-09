import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { clearSessionCookie, requireAuth, setSessionCookie } from "../../lib/auth.ts";
import type { ModuleContext } from "../../lib/module.ts";
import * as service from "./service.ts";

const loginBody = z.object({
  email: z.string().trim().email().max(320),
  password: z.string().min(1).max(200)
});

const devLoginBody = z.object({ email: z.string().trim().email().max(320) });

export async function authRoutes(api: FastifyInstance, { db, config }: ModuleContext) {
  api.post("/auth/login", { config: { public: true } }, async (request, reply) => {
    const body = loginBody.parse(request.body);
    const session = await service.login(db, config, body.email, body.password);
    setSessionCookie(reply, config, session.token, session.expiresAt);
    return { user: session.user };
  });

  api.post("/auth/dev-login", { config: { public: true } }, async (request, reply) => {
    const body = devLoginBody.parse(request.body);
    const session = await service.devLogin(db, config, body.email);
    setSessionCookie(reply, config, session.token, session.expiresAt);
    return { user: session.user };
  });

  api.post("/auth/logout", { config: { public: true } }, async (request, reply) => {
    if (request.auth) await service.logout(db, request.auth.sessionId);
    clearSessionCookie(reply, config);
    return reply.status(204).send();
  });

  api.get("/auth/me", async (request) => service.me(db, requireAuth(request)));
}
