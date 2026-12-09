import type { Queryable } from "../../lib/db.ts";
import { notFound } from "../../lib/errors.ts";
import { listPeople } from "../../lib/people.ts";
import type { Actor } from "../../lib/principal.ts";

export interface SpaceDto {
  id: string;
  slug: string;
  name: string;
  organization: { id: string; slug: string; name: string };
}

/** Fase 0: una organización tiene un espacio. Varios espacios por org llegan después. */
export async function currentSpace(q: Queryable, actor: Actor): Promise<SpaceDto> {
  const [row] = await q.query<{ id: string; slug: string; name: string; org_id: string; org_slug: string; org_name: string }>(
    `SELECT s.id, s.slug, s.name, o.id AS org_id, o.slug AS org_slug, o.name AS org_name
       FROM space s JOIN organization o ON o.id = s.org_id
      WHERE s.org_id = $1
      ORDER BY s.created_at LIMIT 1`,
    [actor.orgId]
  );
  if (!row) throw notFound("Tu organización todavía no tiene un espacio.");
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    organization: { id: row.org_id, slug: row.org_slug, name: row.org_name }
  };
}

export async function directory(q: Queryable, actor: Actor) {
  return { people: await listPeople(q, actor.orgId) };
}
