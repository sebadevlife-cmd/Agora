import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import { actorOf } from "../../lib/auth.ts";
import type { Db } from "../../lib/db.ts";
import { forbidden } from "../../lib/errors.ts";
import {
  SUPERADMIN_COOKIE,
  enableTotp,
  getSuperadminRoomId,
  getSuperadminStatus,
  lockSuperadmin,
  requireOrgOwner,
  sessionExpiresAt,
  setupTotp,
  unlockSuperadmin
} from "./service.ts";

function setSessionCookie(reply: FastifyReply, token: string, expiresAt: string) {
  reply.setCookie(SUPERADMIN_COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    expires: new Date(expiresAt)
  });
}

export function registerSuperadminRoutes(scope: FastifyInstance, db: Db): void {
  // Guardia: cualquier petición a /rooms/:roomId/... sobre una sala superadmin exige sesión 2FA activa.
  scope.addHook("onRequest", async (request) => {
    const url = request.url ?? "";
    const match = url.match(/\/rooms\/([0-9a-f-]{36})(?:\/|$)/i);
    if (!match) return;
    const roomId = match[1]!;
    const actor = actorOf(request);
    if (actor.principal.type === "agent") return;
    const saRoomId = await getSuperadminRoomId(db, actor.orgId);
    if (!saRoomId || saRoomId !== roomId) return;

    await requireOrgOwner(db, actor);
    const token = request.cookies?.[SUPERADMIN_COOKIE];
    const valid = token ? await sessionExpiresAt(db, actor.principal.id, token) : null;
    if (!valid) throw forbidden("Sala superadmin bloqueada: ingresá contraseña y código 2FA.");
  });

  scope.get("/superadmin/status", async (request) => {
    const actor = actorOf(request);
    const token = request.cookies?.[SUPERADMIN_COOKIE];
    try {
      return await getSuperadminStatus(db, actor, token);
    } catch {
      return { isOwner: false, totpEnabled: false, unlocked: false, unlockedUntil: null, roomId: null };
    }
  });

  scope.post("/superadmin/totp/setup", async (request) => {
    const actor = actorOf(request);
    const body = z.object({ password: z.string().default("") }).parse(request.body ?? {});
    return setupTotp(db, actor, body.password);
  });

  scope.post("/superadmin/totp/enable", async (request, reply) => {
    const actor = actorOf(request);
    const body = z.object({ password: z.string().default(""), code: z.string().min(6).max(12) }).parse(request.body ?? {});
    const res = await enableTotp(db, actor, body.password, body.code);
    setSessionCookie(reply, res.token, res.expiresAt);
    return { enabled: true, roomId: res.roomId, unlockedUntil: res.expiresAt };
  });

  scope.post("/superadmin/unlock", async (request, reply) => {
    const actor = actorOf(request);
    const body = z.object({ password: z.string().default(""), code: z.string().min(6).max(12) }).parse(request.body ?? {});
    const res = await unlockSuperadmin(db, actor, body.password, body.code);
    setSessionCookie(reply, res.token, res.expiresAt);
    return { unlocked: true, roomId: res.roomId, unlockedUntil: res.expiresAt };
  });

  scope.post("/superadmin/lock", async (request, reply) => {
    const actor = actorOf(request);
    const token = request.cookies?.[SUPERADMIN_COOKIE];
    if (actor.principal.type === "human") await lockSuperadmin(db, actor.principal.id, token);
    reply.clearCookie(SUPERADMIN_COOKIE, { path: "/" });
    return { unlocked: false };
  });
}
