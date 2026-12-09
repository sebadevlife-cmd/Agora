import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { requireRoomAccess } from "../../lib/access.ts";
import type { Db, Queryable } from "../../lib/db.ts";
import { AppError, badRequest, forbidden, notFound } from "../../lib/errors.ts";
import { newId } from "../../lib/ids.ts";
import { emit } from "../../lib/outbox.ts";
import type { Actor } from "../../lib/principal.ts";
import type { Meet } from "./context.ts";
import { MeetEvents } from "./events.ts";
import { meetRoomName } from "./service.ts";

export const guestLinkSchema = z.object({
  label: z.string().trim().max(120).optional(),
  /** Horas de validez del enlace (tope MEET_GUEST_MAX_HOURS). */
  expiresInHours: z.number().positive().max(24 * 30).default(24),
  /** false: el invitado sólo mira y escucha. */
  canPublish: z.boolean().default(true)
});

export const guestJoinSchema = z.object({
  token: z.string().min(10).max(400),
  displayName: z.string().trim().min(1).max(80)
});

interface GuestLinkRow {
  id: string;
  org_id: string;
  room_id: string;
  label: string | null;
  can_publish: boolean;
  expires_at: Date;
  revoked_at: Date | null;
  created_at: Date;
}

const toLinkDto = (row: GuestLinkRow, url?: string) => ({
  id: row.id,
  label: row.label,
  canPublish: row.can_publish,
  expiresAt: new Date(row.expires_at).toISOString(),
  revokedAt: row.revoked_at ? new Date(row.revoked_at).toISOString() : null,
  createdAt: new Date(row.created_at).toISOString(),
  ...(url ? { url } : {})
});

const sign = (secret: string, payload: string) => createHmac("sha256", secret).update(`meet-guest:${payload}`).digest("base64url");

/** <id>.<exp en segundos>.<hmac>: se puede verificar sin base, pero igual se chequea la revocación. */
export function guestToken(secret: string, linkId: string, expiresAt: Date): string {
  const payload = `${linkId}.${Math.floor(expiresAt.getTime() / 1000)}`;
  return `${payload}.${sign(secret, payload)}`;
}

export function readGuestToken(secret: string, token: string, now = Date.now()): { linkId: string; expiresAt: Date } {
  const [id, exp, mac] = token.split(".");
  if (!secret || !id || !exp || !mac) throw forbidden("El enlace de invitado no es válido.");
  const expected = Buffer.from(sign(secret, `${id}.${exp}`));
  const given = Buffer.from(mac);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) throw forbidden("El enlace de invitado no es válido.");
  const expiresAt = new Date(Number(exp) * 1000);
  if (!(expiresAt.getTime() > now)) throw new AppError(410, "guest_link_expired", "El enlace de invitado venció. Pedile uno nuevo a quien te invitó.");
  return { linkId: id, expiresAt };
}

const guestUrl = (meet: Meet, token: string) => `${meet.env.publicUrl}/invitado.html#${encodeURIComponent(token)}`;

export async function createGuestLink(db: Db, meet: Meet, actor: Actor, roomId: string, input: z.infer<typeof guestLinkSchema>) {
  if (!meet.env.guestSecret) throw new AppError(409, "guest_links_disabled", "Configurá MEET_GUEST_SECRET para crear enlaces de invitado.");
  return db.tx(async (q) => {
    const { room } = await requireRoomAccess(q, actor, roomId, "write");
    if (actor.principal.type !== "human") throw forbidden("Sólo una persona puede invitar externos a la reunión.");
    const hours = Math.min(input.expiresInHours, meet.env.guestMaxHours);
    const expiresAt = new Date(Date.now() + hours * 3_600_000);
    const [row] = await q.query<GuestLinkRow>(
      `INSERT INTO meet_guest_link (id, org_id, room_id, label, can_publish, expires_at, created_by_type, created_by_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
      [newId(), room.org_id, room.id, input.label ?? null, input.canPublish, expiresAt, actor.principal.type, actor.principal.id]
    );
    const token = guestToken(meet.env.guestSecret, row!.id, expiresAt);
    const dto = { ...toLinkDto(row!, guestUrl(meet, token)), token };
    await emit(q, { orgId: room.org_id, roomId: room.id, type: MeetEvents.guestLinkCreated, payload: { link: toLinkDto(row!) }, actor: actor.principal });
    return dto;
  });
}

export async function listGuestLinks(q: Queryable, actor: Actor, roomId: string) {
  const { room } = await requireRoomAccess(q, actor, roomId, "write");
  const rows = await q.query<GuestLinkRow>(
    "SELECT * FROM meet_guest_link WHERE room_id = $1 AND revoked_at IS NULL AND expires_at > now() ORDER BY created_at DESC LIMIT 50",
    [room.id]
  );
  return rows.map((row) => toLinkDto(row));
}

export async function revokeGuestLink(db: Db, actor: Actor, roomId: string, linkId: string) {
  const { room } = await requireRoomAccess(db, actor, roomId, "write");
  const [row] = await db.query<GuestLinkRow>(
    "UPDATE meet_guest_link SET revoked_at = coalesce(revoked_at, now()) WHERE id = $1 AND room_id = $2 RETURNING *",
    [linkId, room.id]
  );
  if (!row) throw notFound("No encontramos ese enlace.");
  return toLinkDto(row);
}

/**
 * Entrada pública de un invitado: token de LiveKit con permisos acotados (sin datos, sin
 * cambiar su metadata; sin publicar si el enlace es de sólo lectura) que vence a la hora
 * o cuando vence el enlace, lo que pase primero.
 */
export async function joinAsGuest(q: Queryable, meet: Meet, input: z.infer<typeof guestJoinSchema>, now = Date.now()) {
  const { linkId } = readGuestToken(meet.env.guestSecret, input.token, now);
  const [link] = await q.query<GuestLinkRow & { room_name: string; slug: string; archived_at: Date | null }>(
    `SELECT l.*, r.name AS room_name, r.slug, r.archived_at FROM meet_guest_link l JOIN room r ON r.id = l.room_id WHERE l.id = $1`,
    [linkId]
  );
  if (!link || link.revoked_at || link.archived_at) throw forbidden("El enlace de invitado ya no es válido.");
  const remaining = Math.floor((new Date(link.expires_at).getTime() - now) / 1000);
  if (remaining <= 0) throw new AppError(410, "guest_link_expired", "El enlace de invitado venció. Pedile uno nuevo a quien te invitó.");
  const roomName = await meetRoomName(q, link);
  const displayName = input.displayName.replace(/[\u0000-\u001f]/g, "");
  if (!displayName) throw badRequest("invalid_name", "Escribí tu nombre.");
  const join = await meet.provider.join({
    roomName,
    identity: `guest:${link.id}:${randomBytes(4).toString("hex")}`,
    displayName: `${displayName} (invitado)`,
    canPublish: link.can_publish,
    grant: { canPublish: link.can_publish, canPublishData: false, canSubscribe: true, canUpdateOwnMetadata: false },
    metadata: { kind: "guest", linkId: link.id },
    ttlSeconds: Math.max(60, Math.min(3600, remaining))
  });
  return { provider: meet.provider.kind, room: { name: link.room_name }, roomName, ...join, canPublish: link.can_publish };
}
