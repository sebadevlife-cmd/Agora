import { isUuid, type Queryable } from "./db.ts";
import { conflict, forbidden, notFound } from "./errors.ts";
import type { Actor } from "./principal.ts";

export const roomRoles = ["owner", "editor", "viewer", "agent"] as const;
export type RoomRole = (typeof roomRoles)[number];

/**
 * read   → ver la sala, mensajes, piezas y eventos.
 * write  → publicar mensajes y revisiones.
 * invite → convocar personas o agentes.
 * manage → archivar, quitar miembros, cambiar roles.
 * Los módulos nuevos reutilizan estas acciones o agregan otras acá.
 */
export type RoomAction = "read" | "write" | "invite" | "manage";

const allowed: Record<RoomAction, readonly RoomRole[]> = {
  read: roomRoles,
  write: ["owner", "editor", "agent"],
  invite: ["owner", "editor"],
  manage: ["owner"]
};

export const canDo = (role: RoomRole, action: RoomAction): boolean => allowed[action].includes(role);

export interface RoomRow {
  director_id?: string | null;
  id: string;
  org_id: string;
  space_id: string;
  slug: string;
  kind: "department" | "project";
  name: string;
  icon: string;
  description: string;
  created_by_type: "human" | "agent";
  created_by_id: string;
  archived_at: Date | null;
  is_superadmin?: boolean;
  created_at: Date;
  updated_at: Date;
  /** Presente cuando la sala sale del listado de un miembro. */
  use_count?: number;
}

export interface RoomAccess {
  room: RoomRow;
  role: RoomRole;
}

export interface RoomAccessOptions {
  /** Permite acciones distintas de read en salas archivadas (p. ej. desarchivar). */
  allowArchived?: boolean;
}

/**
 * Única puerta de entrada a todo lo que cuelga de una sala. Otra organización,
 * id inexistente o falta de membresía responden igual: 404.
 */
export async function requireRoomAccess(
  q: Queryable,
  actor: Actor,
  roomId: string,
  action: RoomAction = "read",
  options: RoomAccessOptions = {}
): Promise<RoomAccess> {
  if (!isUuid(roomId)) throw notFound("No encontramos la sala.");
  const [row] = await q.query<RoomRow & { member_role: RoomRole }>(
    `SELECT r.*, m.role AS member_role
       FROM room r
       JOIN room_membership m
         ON m.room_id = r.id AND m.principal_type = $3 AND m.principal_id = $4
      WHERE r.id = $1 AND r.org_id = $2`,
    [roomId, actor.orgId, actor.principal.type, actor.principal.id]
  );
  if (!row) throw notFound("No encontramos la sala.");
  const { member_role: role, ...room } = row;
  if (action !== "read" && room.archived_at && !options.allowArchived) {
    throw conflict("room_archived", "La sala está archivada y no admite cambios.");
  }
  if (!canDo(role, action)) throw forbidden();
  return { room, role };
}
