import type { RoomRole, RoomRow } from "../../lib/access.ts";
import type { Queryable } from "../../lib/db.ts";
import type { Principal } from "../../lib/principal.ts";

export interface MembershipRow {
  room_id: string;
  principal_type: "human" | "agent";
  principal_id: string;
  role: RoomRole;
  added_by_type: "human" | "agent" | null;
  added_by_id: string | null;
  created_at: Date;
}

export interface NewRoom {
  id: string;
  orgId: string;
  spaceId: string;
  slug: string;
  kind: "department" | "project";
  name: string;
  icon: string;
  description: string;
  createdBy: Principal;
}

export async function insertRoom(q: Queryable, room: NewRoom): Promise<RoomRow> {
  const [row] = await q.query<RoomRow>(
    `INSERT INTO room (id, org_id, space_id, slug, kind, name, icon, description, created_by_type, created_by_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
    [room.id, room.orgId, room.spaceId, room.slug, room.kind, room.name, room.icon, room.description,
      room.createdBy.type, room.createdBy.id]
  );
  return row!;
}

export async function slugTaken(q: Queryable, spaceId: string, slug: string): Promise<boolean> {
  const rows = await q.query("SELECT 1 FROM room WHERE space_id = $1 AND slug = $2", [spaceId, slug]);
  return rows.length > 0;
}

export async function insertMembership(
  q: Queryable,
  roomId: string,
  principal: Principal,
  role: RoomRole,
  addedBy: Principal | null
): Promise<MembershipRow | undefined> {
  const [row] = await q.query<MembershipRow>(
    `INSERT INTO room_membership (room_id, principal_type, principal_id, role, added_by_type, added_by_id)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (room_id, principal_type, principal_id) DO NOTHING
     RETURNING *`,
    [roomId, principal.type, principal.id, role, addedBy?.type ?? null, addedBy?.id ?? null]
  );
  return row;
}

export async function deleteMembership(q: Queryable, roomId: string, principal: Principal): Promise<MembershipRow | undefined> {
  const [row] = await q.query<MembershipRow>(
    `DELETE FROM room_membership WHERE room_id = $1 AND principal_type = $2 AND principal_id = $3 RETURNING *`,
    [roomId, principal.type, principal.id]
  );
  return row;
}

export async function listMemberships(q: Queryable, roomId: string): Promise<MembershipRow[]> {
  return q.query<MembershipRow>(
    "SELECT * FROM room_membership WHERE room_id = $1 ORDER BY created_at, principal_type DESC",
    [roomId]
  );
}

export async function countOwners(q: Queryable, roomId: string): Promise<number> {
  const [row] = await q.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM room_membership WHERE room_id = $1 AND role = 'owner'",
    [roomId]
  );
  return row?.n ?? 0;
}

export async function lockRoomRow(q: Queryable, roomId: string): Promise<void> {
  await q.query("SELECT id FROM room WHERE id = $1 FOR UPDATE", [roomId]);
}

export async function listRoomsFor(
  q: Queryable,
  orgId: string,
  principal: Principal,
  includeArchived: boolean
): Promise<Array<RoomRow & { member_role: RoomRole; use_count: number }>> {
  return q.query(
    `SELECT r.*, m.role AS member_role,
            (SELECT count(*)::int FROM message msg
              WHERE msg.room_id = r.id AND msg.author_type = $2 AND msg.author_id = $3) AS use_count
       FROM room r
       JOIN room_membership m ON m.room_id = r.id AND m.principal_type = $2 AND m.principal_id = $3
      WHERE r.org_id = $1 AND ($4::boolean OR r.archived_at IS NULL)
      ORDER BY CASE r.kind WHEN 'department' THEN 0 ELSE 1 END, use_count DESC, r.created_at, r.name`,
    [orgId, principal.type, principal.id, includeArchived]
  );
}

export async function listOrgRooms(q: Queryable, orgId: string): Promise<RoomRow[]> {
  return q.query<RoomRow>(
    `SELECT * FROM room WHERE org_id = $1
      ORDER BY CASE kind WHEN 'department' THEN 0 ELSE 1 END, archived_at IS NOT NULL, name`,
    [orgId]
  );
}

export async function setArchived(q: Queryable, roomId: string, archived: boolean): Promise<RoomRow> {
  const [row] = await q.query<RoomRow>(
    `UPDATE room SET archived_at = CASE WHEN $2::boolean THEN now() ELSE NULL END, updated_at = now()
      WHERE id = $1 RETURNING *`,
    [roomId, archived]
  );
  return row!;
}

export async function findOrgRole(q: Queryable, orgId: string, userId: string): Promise<"admin" | "member" | undefined> {
  const [row] = await q.query<{ org_role: "admin" | "member" }>(
    "SELECT org_role FROM app_user WHERE id = $1 AND org_id = $2",
    [userId, orgId]
  );
  return row?.org_role;
}

export async function findSpace(q: Queryable, orgId: string, spaceId?: string): Promise<{ id: string } | undefined> {
  const [row] = spaceId
    ? await q.query<{ id: string }>("SELECT id FROM space WHERE id = $1 AND org_id = $2", [spaceId, orgId])
    : await q.query<{ id: string }>("SELECT id FROM space WHERE org_id = $1 ORDER BY created_at LIMIT 1", [orgId]);
  return row;
}
