import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { Config } from "./config.ts";
import type { Queryable } from "./db.ts";
import { unauthorized } from "./errors.ts";
import { newId } from "./ids.ts";
import type { Actor, Principal } from "./principal.ts";

export const SESSION_COOKIE = "agora_session";

export interface AuthContext {
  sessionId: string;
  userId: string;
  orgId: string;
  orgRole: "admin" | "member";
  principal: Principal;
}

declare module "fastify" {
  interface FastifyRequest {
    auth: AuthContext | null;
  }
  interface FastifyContextConfig {
    /** Ruta accesible sin sesión (login, health). */
    public?: boolean;
  }
}

// --- Contraseñas (scrypt, sin dependencias nativas) -------------------------

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 } as const;

function scryptAsync(password: string, salt: Buffer, keylen: number, opts: { N: number; r: number; p: number }) {
  return new Promise<Buffer>((resolve, reject) => {
    scrypt(password, salt, keylen, { ...opts, maxmem: 64 * 1024 * 1024 }, (error, key) =>
      error ? reject(error) : resolve(key)
    );
  });
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scryptAsync(password, salt, SCRYPT.keylen, SCRYPT);
  return ["scrypt", SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString("base64url"), key.toString("base64url")].join("$");
}

const DUMMY_HASH = "scrypt$16384$8$1$AAAAAAAAAAAAAAAAAAAAAA$" + "A".repeat(86);

/** Compara en tiempo constante. Con hash nulo igual gasta el trabajo de scrypt. */
export async function verifyPassword(password: string, stored: string | null): Promise<boolean> {
  const [scheme, n, r, p, salt, hash] = (stored ?? DUMMY_HASH).split("$");
  if (scheme !== "scrypt" || !n || !r || !p || !salt || !hash) return false;
  const expected = Buffer.from(hash, "base64url");
  const actual = await scryptAsync(password, Buffer.from(salt, "base64url"), expected.length, {
    N: Number(n),
    r: Number(r),
    p: Number(p)
  });
  return stored !== null && actual.length === expected.length && timingSafeEqual(actual, expected);
}

// --- Sesiones ---------------------------------------------------------------

const tokenHash = (token: string) => createHash("sha256").update(token).digest("hex");

export async function createSession(
  q: Queryable,
  user: { id: string; orgId: string },
  ttlHours: number
): Promise<{ token: string; expiresAt: Date }> {
  const token = randomBytes(32).toString("base64url") + "." + newId();
  const expiresAt = new Date(Date.now() + ttlHours * 3_600_000);
  await q.query(
    "INSERT INTO auth_session (id, user_id, org_id, expires_at) VALUES ($1, $2, $3, $4)",
    [tokenHash(token), user.id, user.orgId, expiresAt]
  );
  return { token, expiresAt };
}

export async function deleteSession(q: Queryable, sessionId: string): Promise<void> {
  await q.query("DELETE FROM auth_session WHERE id = $1", [sessionId]);
}

export async function resolveSession(q: Queryable, token: string): Promise<AuthContext | null> {
  if (!token || token.length > 200) return null;
  const id = tokenHash(token);
  const [row] = await q.query<{ user_id: string; org_id: string; org_role: "admin" | "member" }>(
    `SELECT s.user_id, s.org_id, u.org_role
       FROM auth_session s
       JOIN app_user u ON u.id = s.user_id AND u.org_id = s.org_id
      WHERE s.id = $1 AND s.expires_at > now() AND u.disabled_at IS NULL`,
    [id]
  );
  if (!row) return null;
  return {
    sessionId: id,
    userId: row.user_id,
    orgId: row.org_id,
    orgRole: row.org_role,
    principal: { type: "human", id: row.user_id }
  };
}

export function setSessionCookie(reply: FastifyReply, config: Config, token: string, expiresAt: Date): void {
  reply.setCookie(SESSION_COOKIE, token, {
    path: "/",
    httpOnly: true,
    sameSite: "lax",
    secure: config.cookieSecure,
    expires: expiresAt
  });
}

export function clearSessionCookie(reply: FastifyReply, config: Config): void {
  reply.clearCookie(SESSION_COOKIE, { path: "/", httpOnly: true, sameSite: "lax", secure: config.cookieSecure });
}

// --- Guardia ----------------------------------------------------------------

/** Hook onRequest del prefijo /api/v1: resuelve la sesión y exige login salvo config.public. */
export function authHook(q: Queryable) {
  return async (request: FastifyRequest) => {
    const token = request.cookies[SESSION_COOKIE];
    request.auth = token ? await resolveSession(q, token) : null;
    if (!request.auth && !request.routeOptions.config.public) throw unauthorized();
  };
}

export function requireAuth(request: FastifyRequest): AuthContext {
  if (!request.auth) throw unauthorized();
  return request.auth;
}

export function actorOf(request: FastifyRequest): Actor {
  const auth = requireAuth(request);
  return { orgId: auth.orgId, principal: auth.principal };
}
