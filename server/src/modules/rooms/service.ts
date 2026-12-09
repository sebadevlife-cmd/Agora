import { canDo, requireRoomAccess, type RoomRole, type RoomRow } from "../../lib/access.ts";
import type { Db, Queryable } from "../../lib/db.ts";
import { badRequest, conflict, forbidden, notFound } from "../../lib/errors.ts";
import { newId, slugify } from "../../lib/ids.ts";
import { emit } from "../../lib/outbox.ts";
import { findPeople, personKey, type PersonDto } from "../../lib/people.ts";
import { samePrincipal, type Actor, type Principal } from "../../lib/principal.ts";
import { requireOrgAdmin } from "../organization/service.ts";
import { RoomEvents } from "./events.ts";
import * as repo from "./repo.ts";

export interface RoomDto {
  id: string;
  spaceId: string;
  slug: string;
  kind: "department" | "project";
  name: string;
  icon: string;
  description: string;
  createdBy: Principal;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
  /** Mensajes de esta persona en la sala. La barra ordena por esto. */
  useCount: number;
  myRole?: RoomRole;
}

export interface MemberDto {
  principal: PersonDto;
  role: RoomRole;
  addedAt: string;
}

export interface MemberInput extends Principal {
  role?: RoomRole;
}

export interface CreateRoomInput {
  name: string;
  kind?: "department" | "project";
  icon?: string;
  description?: string;
  slug?: string;
  spaceId?: string;
  members?: MemberInput[];
}

export function toRoomDto(row: RoomRow, myRole?: RoomRole): RoomDto {
  return {
    id: row.id,
    spaceId: row.space_id,
    slug: row.slug,
    kind: row.kind,
    name: row.name,
    icon: row.icon,
    description: row.description,
    createdBy: { type: row.created_by_type, id: row.created_by_id },
    archivedAt: row.archived_at ? new Date(row.archived_at).toISOString() : null,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
    useCount: Number(row.use_count) || 0,
    ...(myRole ? { myRole } : {})
  };
}

async function toMemberDtos(q: Queryable, orgId: string, rows: repo.MembershipRow[]): Promise<MemberDto[]> {
  const people = await findPeople(q, orgId, rows.map((row) => ({ type: row.principal_type, id: row.principal_id })));
  return rows.flatMap((row) => {
    const principal = people.get(personKey({ type: row.principal_type, id: row.principal_id }));
    return principal ? [{ principal, role: row.role, addedAt: new Date(row.created_at).toISOString() }] : [];
  });
}

const defaultRole = (member: Principal): RoomRole => (member.type === "agent" ? "agent" : "editor");

function validateRole(member: MemberInput): RoomRole {
  const role = member.role ?? defaultRole(member);
  if (member.type === "agent" && role !== "agent" && role !== "viewer") {
    throw badRequest("invalid_role", "Un agente sólo puede tener rol de agente o de lectura.");
  }
  if (member.type === "human" && role === "agent") {
    throw badRequest("invalid_role", "Una persona no puede tener rol de agente.");
  }
  return role;
}

async function resolveMembers(q: Queryable, orgId: string, members: readonly MemberInput[]) {
  const unique = new Map(members.map((member) => [personKey(member), member]));
  const people = await findPeople(q, orgId, [...unique.values()]);
  for (const key of unique.keys()) {
    if (!people.has(key)) throw notFound("No encontramos a uno de los participantes.");
  }
  return [...unique.values()];
}

async function uniqueSlug(q: Queryable, spaceId: string, base: string): Promise<string> {
  let slug = base;
  for (let n = 2; await repo.slugTaken(q, spaceId, slug); n += 1) slug = `${base}-${n}`;
  return slug;
}

export async function listRooms(db: Db, actor: Actor, options: { includeArchived?: boolean } = {}) {
  const rows = await repo.listRoomsFor(db, actor.orgId, actor.principal, options.includeArchived ?? false);
  return rows.map(({ member_role, ...room }) => toRoomDto(room, member_role));
}

export async function createRoom(db: Db, actor: Actor, input: CreateRoomInput) {
  if (actor.principal.type !== "human") throw forbidden("Sólo una persona puede crear salas.");
  return db.tx(async (q) => {
    const kind = input.kind ?? "project";
    if (kind === "department" && (await repo.findOrgRole(q, actor.orgId, actor.principal.id)) !== "admin") {
      throw forbidden("Sólo la administración de la organización puede crear departamentos.");
    }
    const space = await repo.findSpace(q, actor.orgId, input.spaceId);
    if (!space) throw notFound("No encontramos el espacio.");
    const members = await resolveMembers(q, actor.orgId, (input.members ?? []).filter((m) => !samePrincipal(m, actor.principal)));
    const roles = members.map(validateRole);
    if (roles.includes("owner")) throw forbidden("Sólo podés sumar dueños después de crear la sala.");

    const room = await repo.insertRoom(q, {
      id: newId(),
      orgId: actor.orgId,
      spaceId: space.id,
      slug: await uniqueSlug(q, space.id, slugify(input.slug ?? input.name)),
      kind,
      name: input.name,
      icon: input.icon ?? "folder",
      description: input.description ?? "",
      createdBy: actor.principal
    });
    await repo.insertMembership(q, room.id, actor.principal, "owner", actor.principal);
    for (const [index, member] of members.entries()) {
      await repo.insertMembership(q, room.id, member, roles[index]!, actor.principal);
    }
    const dto = toRoomDto(room);
    const memberDtos = await toMemberDtos(q, actor.orgId, await repo.listMemberships(q, room.id));
    await emit(q, {
      orgId: actor.orgId,
      roomId: room.id,
      type: RoomEvents.created,
      payload: { room: dto, members: memberDtos },
      actor: actor.principal
    });
    return { room: { ...dto, myRole: "owner" as RoomRole }, members: memberDtos };
  });
}

export async function getRoom(db: Db, actor: Actor, roomId: string) {
  const { room, role } = await requireRoomAccess(db, actor, roomId);
  return toRoomDto(room, role);
}

export async function listOrgRooms(db: Db, actor: Actor) {
  await requireOrgAdmin(db, actor);
  const rows = await repo.listOrgRooms(db, actor.orgId);
  return rows.map((room) => toRoomDto(room));
}

export async function deleteRoom(db: Db, actor: Actor, roomId: string) {
  return db.tx(async (q) => {
    await requireOrgAdmin(q, actor);
    const [room] = await q.query<RoomRow>("SELECT * FROM room WHERE id = $1 AND org_id = $2", [roomId, actor.orgId]);
    if (!room) throw notFound("No encontramos la sala.");
    await emit(q, {
      orgId: actor.orgId, roomId: room.id, type: RoomEvents.deleted,
      payload: { roomId: room.id, name: room.name }, actor: actor.principal
    });
    await q.query("DELETE FROM room WHERE id = $1", [room.id]);
    return { id: room.id, name: room.name };
  });
}

export async function archiveRoom(db: Db, actor: Actor, roomId: string) {
  return db.tx(async (q) => {
    const { room, role } = await requireRoomAccess(q, actor, roomId, "manage", { allowArchived: true });
    if (room.archived_at) return toRoomDto(room, role);
    const updated = toRoomDto(await repo.setArchived(q, room.id, true), role);
    const { myRole: _omit, ...payload } = updated;
    await emit(q, { orgId: actor.orgId, roomId: room.id, type: RoomEvents.archived, payload: { room: payload }, actor: actor.principal });
    return updated;
  });
}

export async function listMembers(q: Queryable, actor: Actor, roomId: string): Promise<MemberDto[]> {
  const { room } = await requireRoomAccess(q, actor, roomId);
  return toMemberDtos(q, actor.orgId, await repo.listMemberships(q, room.id));
}

export async function addMembers(db: Db, actor: Actor, roomId: string, input: MemberInput[]) {
  return db.tx(async (q) => {
    const { room, role } = await requireRoomAccess(q, actor, roomId, "invite");
    if (room.is_superadmin) throw forbidden("La sala de superadmin es exclusiva del administrador principal y el Agente Maestro.");
    const members = await resolveMembers(q, actor.orgId, input);
    const roles = members.map(validateRole);
    if (roles.includes("owner") && role !== "owner") throw forbidden("Sólo quien es dueño de la sala puede sumar dueños.");
    const added: repo.MembershipRow[] = [];
    for (const [index, member] of members.entries()) {
      const row = await repo.insertMembership(q, room.id, member, roles[index]!, actor.principal);
      if (row) added.push(row);
    }
    const dtos = await toMemberDtos(q, actor.orgId, added);
    for (const member of dtos) {
      await emit(q, { orgId: actor.orgId, roomId: room.id, type: RoomEvents.memberAdded, payload: { member }, actor: actor.principal });
    }
    return { added: dtos };
  });
}

export async function removeMember(db: Db, actor: Actor, roomId: string, target: Principal) {
  return db.tx(async (q) => {
    const self = samePrincipal(actor.principal, target);
    const { room, role } = await requireRoomAccess(q, actor, roomId, self ? "read" : "manage", { allowArchived: self });
    if (!self && !canDo(role, "manage")) throw forbidden();
    await repo.lockRoomRow(q, room.id);
    const removed = await repo.deleteMembership(q, room.id, target);
    if (!removed) throw notFound("Esa persona o agente no participa de la sala.");
    if (removed.role === "owner" && (await repo.countOwners(q, room.id)) === 0) {
      throw conflict("last_owner", "La sala necesita al menos una persona con rol de dueña.");
    }
    await emit(q, {
      orgId: actor.orgId,
      roomId: room.id,
      type: RoomEvents.memberRemoved,
      payload: { principal: target, role: removed.role },
      actor: actor.principal
    });
  });
}

export async function roomSnapshot(q: Queryable, actor: Actor, room: RoomRow, role: RoomRole) {
  return {
    room: toRoomDto(room, role),
    members: await toMemberDtos(q, actor.orgId, await repo.listMemberships(q, room.id))
  };
}
