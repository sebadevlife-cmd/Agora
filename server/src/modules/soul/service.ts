import { z } from "zod";
import { requireRoomAccess } from "../../lib/access.ts";
import type { Db, Queryable } from "../../lib/db.ts";
import { conflict, forbidden } from "../../lib/errors.ts";
import { newId } from "../../lib/ids.ts";
import { emit } from "../../lib/outbox.ts";
import { findPeople, personKey, type PersonDto } from "../../lib/people.ts";
import type { Actor, Principal } from "../../lib/principal.ts";
import { SoulEvents } from "./events.ts";
import * as repo from "./repo.ts";

const line = (max: number) => z.string().trim().max(max);

export const soulFieldsSchema = z.object({
  purpose: line(1000).default(""),
  principles: z.array(line(500).min(1)).max(30).default([]),
  rituals: z
    .array(z.object({ name: line(120).min(1), cadence: line(120).default(""), description: line(600).default("") }))
    .max(20)
    .default([]),
  qualityBar: z.array(line(500).min(1)).max(30).default([]),
  voice: line(1000).default(""),
  decisionRules: z.array(line(500).min(1)).max(30).default([])
});

export type SoulFields = z.infer<typeof soulFieldsSchema>;

export const emptyFields = (): SoulFields => soulFieldsSchema.parse({});

export interface SoulDto {
  roomId: string | null;
  /** room: la sala tiene su propio Soul. org: hereda el de la organización. empty: no hay ninguno. */
  source: "room" | "org" | "empty";
  /** Versión del Soul propio de la sala (0 si hereda). Es la base para la concurrencia optimista. */
  version: number;
  markdown: string;
  fields: SoulFields;
  updatedBy: PersonDto | null;
  updatedAt: string | null;
  orgDefault: { version: number; updatedAt: string } | null;
}

export interface SoulVersionDto {
  id: string;
  version: number;
  markdown: string;
  fields: SoulFields;
  note: string;
  author: Principal;
  createdAt: string;
}

const readFields = (value: unknown): SoulFields => {
  const parsed = soulFieldsSchema.safeParse(value);
  return parsed.success ? parsed.data : emptyFields();
};

async function toDto(q: Queryable, orgId: string, roomId: string | null, own: repo.SoulRow | undefined, org: repo.SoulRow | undefined): Promise<SoulDto> {
  const effective = own ?? org;
  const author = effective ? { type: effective.updated_by_type, id: effective.updated_by_id } : null;
  const people = author ? await findPeople(q, orgId, [author]) : new Map<string, PersonDto>();
  return {
    roomId,
    source: own ? "room" : org ? "org" : "empty",
    version: own?.version ?? 0,
    markdown: effective?.markdown ?? "",
    fields: readFields(effective?.fields),
    updatedBy: author ? people.get(personKey(author)) ?? null : null,
    updatedAt: effective ? new Date(effective.updated_at).toISOString() : null,
    orgDefault: org ? { version: org.version, updatedAt: new Date(org.updated_at).toISOString() } : null
  };
}

const toVersionDto = (row: repo.SoulVersionRow): SoulVersionDto => ({
  id: row.id,
  version: row.version,
  markdown: row.markdown,
  fields: readFields(row.fields),
  note: row.note,
  author: { type: row.author_type, id: row.author_id },
  createdAt: new Date(row.created_at).toISOString()
});

async function effectiveSoul(q: Queryable, orgId: string, roomId: string): Promise<SoulDto> {
  return toDto(q, orgId, roomId, await repo.findRoomSoul(q, roomId), await repo.findOrgSoul(q, orgId));
}

export async function getSoul(q: Queryable, actor: Actor, roomId: string): Promise<SoulDto> {
  const { room } = await requireRoomAccess(q, actor, roomId);
  return effectiveSoul(q, actor.orgId, room.id);
}

export interface SaveSoulInput {
  /** Versión sobre la que se editó (0 si la sala heredaba). Distinta de la vigente: 409. */
  baseVersion: number;
  markdown: string;
  fields?: unknown;
  note?: string;
}

function assertHumanEditor(actor: Actor) {
  if (actor.principal.type !== "human") throw forbidden("El Soul de la sala lo editan las personas del equipo.");
}

async function writeSoul(q: Queryable, actor: Actor, roomId: string | null, current: repo.SoulRow | undefined, input: SaveSoulInput, conflictDto: () => Promise<SoulDto>) {
  if ((current?.version ?? 0) !== input.baseVersion) {
    throw conflict("soul_conflict", "El Soul cambió mientras lo editabas. Revisá la última versión y volvé a intentar.", {
      baseVersion: input.baseVersion,
      current: await conflictDto()
    });
  }
  const fields = soulFieldsSchema.parse(input.fields ?? {});
  const markdown = input.markdown.trim();
  const row = current
    ? await repo.updateSoul(q, current.id, { version: current.version + 1, markdown, fields, author: actor.principal })
    : await repo.insertSoul(q, { id: newId(), orgId: actor.orgId, roomId, version: 1, markdown, fields, author: actor.principal });
  await repo.insertVersion(q, row, input.note?.trim() || (current ? "Edición del Soul" : "Primera versión del Soul"), newId());
  return row;
}

/**
 * Suma una regla confirmada por una persona al Soul de la sala.
 * Si la sala heredaba el Soul de la organización, deja una copia propia.
 */
export async function learnDecisionRule(q: Queryable, actor: Actor, roomId: string, rule: string): Promise<boolean> {
  const text = rule.trim().replace(/\s+/g, " ").slice(0, 500);
  if (text.length < 8) return false;
  assertHumanEditor(actor);
  const { room } = await requireRoomAccess(q, actor, roomId, "write");
  const current = await repo.findRoomSoul(q, room.id, true);
  const effective = await effectiveSoul(q, actor.orgId, room.id);
  const fields = soulFieldsSchema.parse(effective.fields);
  const folded = text.toLocaleLowerCase("es");
  if (fields.decisionRules.some((item) => item.toLocaleLowerCase("es") === folded)) return false;
  if (fields.decisionRules.length >= 30) fields.decisionRules.shift();
  fields.decisionRules.push(text);
  await writeSoul(q, actor, room.id, current, {
    baseVersion: current?.version ?? 0,
    markdown: effective.markdown,
    fields,
    note: "Aprendizaje confirmado en la conversación"
  }, () => effectiveSoul(q, actor.orgId, room.id));
  const soul = await effectiveSoul(q, actor.orgId, room.id);
  await emit(q, { orgId: actor.orgId, roomId: room.id, type: SoulEvents.updated, payload: { soul }, actor: actor.principal });
  return true;
}

/** Guarda el Soul propio de la sala (crea la sobrescritura si heredaba). */
export async function saveSoul(db: Db, actor: Actor, roomId: string, input: SaveSoulInput): Promise<SoulDto> {
  assertHumanEditor(actor);
  return db.tx(async (q) => {
    const { room } = await requireRoomAccess(q, actor, roomId, "write");
    const current = await repo.findRoomSoul(q, room.id, true);
    await writeSoul(q, actor, room.id, current, input, () => effectiveSoul(q, actor.orgId, room.id));
    const soul = await effectiveSoul(q, actor.orgId, room.id);
    await emit(q, { orgId: actor.orgId, roomId: room.id, type: SoulEvents.updated, payload: { soul }, actor: actor.principal });
    return soul;
  });
}

/** Quita el Soul propio: la sala vuelve a heredar el de la organización. */
export async function resetSoul(db: Db, actor: Actor, roomId: string): Promise<SoulDto> {
  return db.tx(async (q) => {
    const { room } = await requireRoomAccess(q, actor, roomId, "manage");
    const current = await repo.findRoomSoul(q, room.id, true);
    if (current) await repo.deleteSoul(q, current.id);
    const soul = await effectiveSoul(q, actor.orgId, room.id);
    if (current) await emit(q, { orgId: actor.orgId, roomId: room.id, type: SoulEvents.updated, payload: { soul }, actor: actor.principal });
    return soul;
  });
}

export async function listSoulVersions(q: Queryable, actor: Actor, roomId: string, limit = 50): Promise<SoulVersionDto[]> {
  const { room } = await requireRoomAccess(q, actor, roomId);
  const own = await repo.findRoomSoul(q, room.id);
  return own ? (await repo.listVersions(q, own.id, limit)).map(toVersionDto) : [];
}

// --- Soul por defecto de la organización ---------------------------------------

async function orgRole(q: Queryable, actor: Actor): Promise<"admin" | "member" | null> {
  if (actor.principal.type !== "human") return null;
  const [row] = await q.query<{ org_role: "admin" | "member" }>(
    "SELECT org_role FROM app_user WHERE id = $1 AND org_id = $2 AND disabled_at IS NULL",
    [actor.principal.id, actor.orgId]
  );
  return row?.org_role ?? null;
}

export async function getOrgSoul(q: Queryable, actor: Actor) {
  const org = await repo.findOrgSoul(q, actor.orgId);
  const dto = await toDto(q, actor.orgId, null, undefined, org);
  return { ...dto, source: org ? ("org" as const) : ("empty" as const), version: org?.version ?? 0, canEdit: (await orgRole(q, actor)) === "admin" };
}

export async function saveOrgSoul(db: Db, actor: Actor, input: SaveSoulInput) {
  return db.tx(async (q) => {
    if ((await orgRole(q, actor)) !== "admin") throw forbidden("Sólo la administración de la organización edita el Soul por defecto.");
    const current = await repo.findOrgSoul(q, actor.orgId, true);
    await writeSoul(q, actor, null, current, input, () => getOrgSoul(q, actor));
    const soul = await getOrgSoul(q, actor);
    await emit(q, { orgId: actor.orgId, roomId: null, type: SoulEvents.defaultUpdated, payload: { soul }, actor: actor.principal });
    return soul;
  });
}

// --- Contexto para agentes ------------------------------------------------------

const bullets = (items: readonly string[]) => items.map((item) => `- ${item}`).join("\n");

/** Texto del Soul listo para sumar al contexto de un agente. */
export function renderSoulContext(roomName: string, soul: Pick<SoulDto, "markdown" | "fields" | "source">): string {
  if (soul.source === "empty") return "";
  const f = soul.fields;
  const parts = [`# Soul de la sala ${roomName}`];
  if (f.purpose) parts.push(`## Propósito\n${f.purpose}`);
  if (f.principles.length) parts.push(`## Principios\n${bullets(f.principles)}`);
  if (f.rituals.length) {
    parts.push(`## Rituales\n${bullets(f.rituals.map((r) => [r.name, r.cadence && `(${r.cadence})`, r.description && `: ${r.description}`].filter(Boolean).join(" ")))}`);
  }
  if (f.qualityBar.length) parts.push(`## Definición de terminado\n${bullets(f.qualityBar)}`);
  if (f.voice) parts.push(`## Tono y voz\n${f.voice}`);
  if (f.decisionRules.length) parts.push(`## Cómo decidimos\n${bullets(f.decisionRules)}`);
  if (soul.markdown) parts.push(`## Manifiesto\n${soul.markdown}`);
  return parts.join("\n\n");
}

/**
 * Proveedor de contexto para el runtime de agentes: devuelve el Soul efectivo de la sala
 * (propio o heredado) como texto. No revisa membresía: el runtime ya resolvió la sala.
 */
export async function getSoulContext(q: Queryable, scope: { orgId: string; roomId: string }): Promise<string> {
  const [room] = await q.query<{ name: string }>("SELECT name FROM room WHERE id = $1 AND org_id = $2", [scope.roomId, scope.orgId]);
  if (!room) return "";
  return renderSoulContext(room.name, await effectiveSoul(q, scope.orgId, scope.roomId));
}

export async function soulSnapshot(q: Queryable, orgId: string, roomId: string) {
  return { soul: await effectiveSoul(q, orgId, roomId) };
}
