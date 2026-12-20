import { requireRoomAccess } from "../../lib/access.ts";
import type { Db, Queryable } from "../../lib/db.ts";
import { badRequest, forbidden } from "../../lib/errors.ts";
import type { Principal } from "../../lib/principal.ts";
import type { Actor } from "../../lib/principal.ts";
import { loadSkillCatalog, loadSkillSummaries, MAX_SKILLS_PER_ROOM, type SkillSummary } from "./loader.ts";

/** Skills de wondelai que recibe cada pack de departamento. */
export const SKILLS_BY_PACK = {
  marketing: [
    "storybrand-messaging", "obviously-awesome", "jobs-to-be-done", "cro-methodology",
    "scorecard-marketing", "contagious", "made-to-stick", "one-page-marketing"
  ],
  "ai-factory": [
    "clean-code", "refactoring-patterns", "clean-architecture", "pragmatic-programmer",
    "ddia-systems", "release-it", "working-with-legacy-code", "harness-audit"
  ],
  producto: [
    "continuous-discovery", "inspired-product", "lean-startup", "design-sprint",
    "mom-test", "ux-heuristics", "hooked-ux", "design-everyday-things"
  ],
  ventas: ["predictable-revenue", "hundred-million-offers", "influence-psychology", "negotiation", "made-to-stick"],
  direccion: [
    "traction-eos", "good-strategy-bad-strategy", "blue-ocean-strategy", "crossing-the-chasm",
    "high-output-management", "team-topologies", "lean-analytics"
  ],
  "operaciones-finanzas": ["lean-analytics", "high-output-management", "traction-eos"],
  talento: ["drive-motivation", "high-output-management", "team-topologies"],
  soporte: ["ux-heuristics", "technical-documentation", "mom-test"],
  legal: []
} as const satisfies Record<string, readonly string[]>;

/** Defaults por slug de sala. Las salas sin pack reciben skills de marca, web o lanzamiento. */
export const ROOM_SKILLS: Record<string, readonly string[]> = {
  marketing: SKILLS_BY_PACK.marketing,
  direccion: SKILLS_BY_PACK.direccion,
  producto: SKILLS_BY_PACK.producto,
  tecnologia: SKILLS_BY_PACK["ai-factory"],
  "ai-factory": SKILLS_BY_PACK["ai-factory"],
  finanzas: SKILLS_BY_PACK["operaciones-finanzas"],
  ventas: SKILLS_BY_PACK.ventas,
  soporte: SKILLS_BY_PACK.soporte,
  talento: SKILLS_BY_PACK.talento,
  legal: SKILLS_BY_PACK.legal,
  marca: ["storybrand-messaging", "obviously-awesome", "made-to-stick"],
  web: ["storybrand-messaging", "top-design", "web-typography", "refactoring-ui"],
  forma: ["obviously-awesome", "jobs-to-be-done", "storybrand-messaging", "one-page-marketing"]
};

export function allSkillKeys(): string[] {
  return [...new Set([
    ...Object.values(SKILLS_BY_PACK).flat(),
    ...Object.values(ROOM_SKILLS).flat()
  ])];
}

export function defaultSkillsForRoom(room: { slug: string }): string[] {
  return [...(ROOM_SKILLS[room.slug] ?? [])].slice(0, MAX_SKILLS_PER_ROOM);
}

/**
 * Asigna skills por defecto a una sala. Es idempotente: si la fila ya existe
 * (aunque esté desactivada por una persona) no la vuelve a prender.
 */
export async function ensureRoomSkills(
  q: Queryable,
  input: { orgId: string; roomId: string; keys: readonly string[]; by: Principal; source?: "pack" | "sala" }
): Promise<number> {
  const catalog = await loadSkillCatalog();
  const keys = [...new Set(input.keys)];
  for (const key of keys) {
    if (!catalog.has(key)) throw new Error(`La skill ${key} no está en el catálogo de wondelai.`);
  }
  const inserted: string[] = [];
  for (const key of keys.slice(0, MAX_SKILLS_PER_ROOM)) {
    const rows = await q.query<{ skill_key: string }>(
      `INSERT INTO room_skill (room_id, org_id, skill_key, enabled, source, added_by_type, added_by_id)
       VALUES ($1, $2, $3, true, $4, $5, $6)
       ON CONFLICT (room_id, skill_key) DO NOTHING
       RETURNING skill_key`,
      [input.roomId, input.orgId, key, input.source ?? "pack", input.by.type, input.by.id]
    );
    if (rows[0]) inserted.push(rows[0].skill_key);
  }
  return inserted.length;
}

/** Backfill idempotente al arrancar: pone los defaults en las salas activas. */
export async function ensureAllRoomDefaultSkills(db: Db): Promise<number> {
  const rooms = await db.query<{ id: string; org_id: string; slug: string; name: string; created_by_type: "human" | "agent"; created_by_id: string }>(
    "SELECT id, org_id, slug, name, created_by_type, created_by_id FROM room WHERE archived_at IS NULL"
  );
  let touched = 0;
  for (const room of rooms) {
    const keys = defaultSkillsForRoom(room);
    if (!keys.length) continue;
    const inserted = await ensureRoomSkills(db, {
      orgId: room.org_id, roomId: room.id, keys,
      by: { type: room.created_by_type, id: room.created_by_id }
    });
    if (inserted) touched += 1;
  }
  return touched;
}

export async function activeRoomSkills(q: Queryable, orgId: string, roomId: string): Promise<string[]> {
  const rows = await q.query<{ skill_key: string }>(
    "SELECT skill_key FROM room_skill WHERE room_id = $1 AND org_id = $2 AND enabled = true ORDER BY created_at, skill_key",
    [roomId, orgId]
  );
  return rows.map((row) => row.skill_key);
}

export interface RoomSkillView extends SkillSummary {
  enabled: boolean;
  source: "pack" | "sala";
}

export async function listRoomSkills(q: Queryable, actor: Actor, roomId: string): Promise<{ skills: RoomSkillView[]; catalog: SkillSummary[] }> {
  const { room } = await requireRoomAccess(q, actor, roomId);
  const [rows, catalog] = await Promise.all([
    q.query<{ skill_key: string; enabled: boolean; source: "pack" | "sala" }>(
      "SELECT skill_key, enabled, source FROM room_skill WHERE room_id = $1 AND org_id = $2 ORDER BY skill_key",
      [room.id, actor.orgId]
    ),
    loadSkillSummaries()
  ]);
  const byKey = new Map(catalog.map((item) => [item.key, item]));
  const skills = rows.flatMap((row) => {
    const meta = byKey.get(row.skill_key);
    return meta ? [{ ...meta, enabled: row.enabled, source: row.source }] : [];
  });
  return { skills, catalog };
}

export async function setRoomSkills(db: Db, actor: Actor, roomId: string, keys: readonly string[]): Promise<{ skills: RoomSkillView[]; catalog: SkillSummary[] }> {
  if (actor.principal.type !== "human") throw forbidden("Sólo una persona puede cambiar las skills de la sala.");
  const unique = [...new Set(keys)];
  if (unique.length > MAX_SKILLS_PER_ROOM) {
    throw badRequest("too_many_skills", `Una sala puede tener hasta ${MAX_SKILLS_PER_ROOM} skills.`);
  }
  const catalog = await loadSkillCatalog();
  for (const key of unique) {
    if (!catalog.has(key)) throw badRequest("unknown_skill", `La skill ${key} no está en el catálogo.`);
  }
  return db.tx(async (q) => {
    const { room } = await requireRoomAccess(q, actor, roomId, "manage");
    const existing = await q.query<{ skill_key: string }>(
      "SELECT skill_key FROM room_skill WHERE room_id = $1 AND org_id = $2",
      [room.id, actor.orgId]
    );
    const present = new Set(existing.map((row) => row.skill_key));
    await q.query(
      "UPDATE room_skill SET enabled = (skill_key = ANY($2::text[])) WHERE room_id = $1 AND org_id = $3",
      [room.id, unique, actor.orgId]
    );
    for (const key of unique) {
      if (present.has(key)) continue;
      await q.query(
        `INSERT INTO room_skill (room_id, org_id, skill_key, enabled, source, added_by_type, added_by_id)
         VALUES ($1, $2, $3, true, 'sala', $4, $5)
         ON CONFLICT (room_id, skill_key) DO UPDATE SET enabled = true`,
        [room.id, actor.orgId, key, actor.principal.type, actor.principal.id]
      );
    }
    return listRoomSkills(q, actor, roomId);
  });
}

export async function roomSkillsSnapshot(q: Queryable, orgId: string, roomId: string): Promise<{ skills: string[] }> {
  return { skills: await activeRoomSkills(q, orgId, roomId) };
}
