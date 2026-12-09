import type { Queryable } from "../../lib/db.ts";

export interface UserRow {
  id: string;
  org_id: string;
  email: string;
  name: string;
  title: string;
  initials: string;
  avatar_color: string;
  org_role: "admin" | "member";
  locale?: "es" | "en";
  password_hash: string | null;
  disabled_at: Date | null;
}

export interface OrganizationRow {
  id: string;
  slug: string;
  name: string;
}

export async function findUserByEmail(q: Queryable, email: string): Promise<UserRow | undefined> {
  const [row] = await q.query<UserRow>("SELECT * FROM app_user WHERE lower(email) = lower($1)", [email]);
  return row;
}

export async function findUserById(q: Queryable, orgId: string, userId: string): Promise<UserRow | undefined> {
  const [row] = await q.query<UserRow>("SELECT * FROM app_user WHERE id = $1 AND org_id = $2", [userId, orgId]);
  return row;
}

export async function findOrganization(q: Queryable, orgId: string): Promise<OrganizationRow | undefined> {
  const [row] = await q.query<OrganizationRow>("SELECT id, slug, name FROM organization WHERE id = $1", [orgId]);
  return row;
}
