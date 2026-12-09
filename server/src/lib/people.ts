import type { Queryable } from "./db.ts";
import type { Principal, PrincipalType } from "./principal.ts";

/** Ficha pública de un participante (persona o agente) dentro de la organización. */
export interface PersonDto {
  type: PrincipalType;
  id: string;
  name: string;
  role: string;
  initials: string;
  color: string;
  slug?: string;
  department?: string | null;
  email?: string;
}

interface PersonRow {
  type: PrincipalType;
  id: string;
  name: string;
  role: string;
  initials: string;
  color: string;
  slug: string | null;
  department: string | null;
  email: string | null;
}

const PEOPLE_SQL = `
  SELECT 'human' AS type, id, name, title AS role, initials, avatar_color AS color,
         NULL::text AS slug, NULL::text AS department, email
    FROM app_user WHERE org_id = $1 AND disabled_at IS NULL
  UNION ALL
  SELECT 'agent' AS type, id, name, role, initials, avatar_color AS color,
         slug, department, NULL::text AS email
    FROM agent WHERE org_id = $1 AND archived_at IS NULL`;

export function toPersonDto(row: PersonRow): PersonDto {
  const dto: PersonDto = {
    type: row.type,
    id: row.id,
    name: row.name,
    role: row.role,
    initials: row.initials,
    color: row.color
  };
  if (row.type === "agent") {
    dto.slug = row.slug ?? "";
    dto.department = row.department;
  } else if (row.email) {
    dto.email = row.email;
  }
  return dto;
}

export async function listPeople(q: Queryable, orgId: string): Promise<PersonDto[]> {
  const rows = await q.query<PersonRow>(`${PEOPLE_SQL} ORDER BY type DESC, name`, [orgId]);
  return rows.map(toPersonDto);
}

/** Resuelve principals de la organización; los que no existen o son de otra org no vuelven. */
export async function findPeople(q: Queryable, orgId: string, refs: readonly Principal[]): Promise<Map<string, PersonDto>> {
  const result = new Map<string, PersonDto>();
  if (!refs.length) return result;
  const rows = await q.query<PersonRow>(
    `SELECT * FROM (${PEOPLE_SQL}) p WHERE p.id = ANY($2::uuid[])`,
    [orgId, [...new Set(refs.map((ref) => ref.id))]]
  );
  for (const row of rows) result.set(personKey(row), toPersonDto(row));
  return result;
}

export const personKey = (ref: { type: PrincipalType | string; id: string }): string => `${ref.type}:${ref.id}`;
