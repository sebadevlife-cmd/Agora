import { createSession, deleteSession, verifyPassword, type AuthContext } from "../../lib/auth.ts";
import type { Config } from "../../lib/config.ts";
import type { Queryable } from "../../lib/db.ts";
import { AppError, notFound, unauthorized } from "../../lib/errors.ts";
import { findOrganization, findUserByEmail, findUserById, type UserRow } from "./repo.ts";

export interface UserDto {
  id: string;
  email: string;
  name: string;
  title: string;
  initials: string;
  color: string;
  orgRole: "admin" | "member";
  locale: "es" | "en";
}

export const toUserDto = (row: UserRow): UserDto => ({
  id: row.id,
  email: row.email,
  name: row.name,
  title: row.title,
  initials: row.initials,
  color: row.avatar_color,
  orgRole: row.org_role,
  locale: row.locale === "en" ? "en" : "es"
});

const INVALID_CREDENTIALS = "El correo o la contraseña no coinciden.";

async function openSession(q: Queryable, config: Config, user: UserRow) {
  const session = await createSession(q, { id: user.id, orgId: user.org_id }, config.sessionTtlHours);
  return { ...session, user: toUserDto(user) };
}

export async function login(q: Queryable, config: Config, email: string, password: string) {
  const user = await findUserByEmail(q, email);
  const valid = await verifyPassword(password, user?.password_hash ?? null);
  if (!user || !valid || user.disabled_at) throw unauthorized(INVALID_CREDENTIALS);
  return openSession(q, config, user);
}

/** Sólo desarrollo: entra como un usuario sembrado sin contraseña. */
export async function devLogin(q: Queryable, config: Config, email: string) {
  if (!config.devLogin) throw notFound("La ruta no existe.");
  const user = await findUserByEmail(q, email);
  if (!user || user.disabled_at) throw new AppError(404, "not_found", "No hay un usuario con ese correo.");
  return openSession(q, config, user);
}

export const logout = (q: Queryable, sessionId: string) => deleteSession(q, sessionId);

export async function me(q: Queryable, auth: AuthContext) {
  const [user, organization] = await Promise.all([
    findUserById(q, auth.orgId, auth.userId),
    findOrganization(q, auth.orgId)
  ]);
  if (!user || !organization) throw unauthorized();
  return { user: toUserDto(user), organization, principal: auth.principal };
}
