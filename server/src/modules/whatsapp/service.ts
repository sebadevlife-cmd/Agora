import type { Queryable } from "../../lib/db.ts";
import { badRequest } from "../../lib/errors.ts";
import { newId } from "../../lib/ids.ts";
import { requireRoomAccess, type RoomAction } from "../../lib/access.ts";
import type { Actor } from "../../lib/principal.ts";
import * as link from "./link.ts";
import { canReply, contactKey, contactLabel, messageCard, opacify } from "./opacify.ts";

export interface WhatsappMessage {
  id: string;
  contactKey: string;
  contactLabel: string;
  name: string;
  phone: string;
  direction: "in" | "out";
  text: string;
  redactions: number;
  status: "received" | "sent";
  card: ReturnType<typeof messageCard>;
  createdAt: string;
}

interface MessageRow {
  id: string;
  contact_key: string;
  contact_label: string;
  contact_name: string;
  contact_phone: string;
  direction: "in" | "out";
  agent_text: string;
  redactions: number;
  status: "received" | "sent";
  created_at: Date;
}

const toDto = (row: MessageRow): WhatsappMessage => ({
  id: row.id,
  contactKey: row.contact_key,
  contactLabel: row.contact_label,
  name: row.contact_name ?? "",
  phone: row.contact_phone ?? "",
  direction: row.direction,
  text: row.agent_text,
  redactions: row.redactions,
  status: row.status,
  card: messageCard({ contactLabel: row.contact_label, direction: row.direction, text: row.agent_text }),
  createdAt: new Date(row.created_at).toISOString()
});

async function room(q: Queryable, actor: Actor, roomId: string, action: RoomAction) {
  return requireRoomAccess(q, actor, roomId, action);
}

export async function listMessages(q: Queryable, actor: Actor, roomId: string): Promise<WhatsappMessage[]> {
  const { room: current } = await room(q, actor, roomId, "read");
  const rows = await q.query<MessageRow>(
    `SELECT * FROM whatsapp_message WHERE org_id = $1 AND room_id = $2 ORDER BY created_at ASC LIMIT 400`,
    [current.org_id, current.id]
  );
  return rows.map(toDto);
}

export async function receiveMessage(
  q: Queryable,
  actor: Actor,
  roomId: string,
  input: { from: string; name?: string; text: string }
): Promise<WhatsappMessage> {
  const { room: current } = await room(q, actor, roomId, "write");
  const digits = input.from.replace(/\D/g, "");
  if (digits.length < 8 || digits.length > 15) throw badRequest("whatsapp_phone", "El teléfono tiene que tener entre 8 y 15 dígitos.");
  const hidden = opacify(input.text.trim());
  if (!hidden.text) throw badRequest("whatsapp_empty", "Escribe el mensaje.");
  const row = await insert(q, {
    orgId: current.org_id,
    roomId: current.id,
    contactKey: contactKey(input.from),
    contactLabel: contactLabel(input.name ?? "", input.from),
    contactName: (input.name ?? "").trim().slice(0, 80),
    contactPhone: "",
    direction: "in",
    text: hidden.text,
    redactions: hidden.redactions,
    status: "received"
  });
  return toDto(row);
}

export async function linkStatus(q: Queryable, actor: Actor, roomId: string) {
  const { room: current } = await room(q, actor, roomId, "read");
  return link.status(current.id);
}

export function resumeSaved(q: Queryable): Promise<void> {
  return link.resumeSaved(q);
}

export async function startLink(q: Queryable, actor: Actor, roomId: string) {
  const { room: current } = await room(q, actor, roomId, "write");
  return link.connect(q, { id: current.id, orgId: current.org_id });
}

export async function pairLink(q: Queryable, actor: Actor, roomId: string, phone: string) {
  const { room: current } = await room(q, actor, roomId, "write");
  return link.pair(q, { id: current.id, orgId: current.org_id }, phone);
}

export async function stopLink(q: Queryable, actor: Actor, roomId: string) {
  const { room: current } = await room(q, actor, roomId, "write");
  return link.disconnect(current.id);
}

export async function recordLive(q: Queryable, input: {
  id?: string;
  orgId: string;
  roomId: string;
  contactKey: string;
  contactLabel: string;
  contactName?: string;
  contactPhone?: string;
  direction: "in" | "out";
  text: string;
}): Promise<void> {
  const hidden = opacify(input.text.trim());
  if (!hidden.text) return;
  await q.query(
    `INSERT INTO whatsapp_message (id, org_id, room_id, contact_key, contact_label, contact_name, contact_phone, direction, agent_text, redactions, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     ON CONFLICT (id) DO NOTHING`,
    [
      input.id ?? newId(),
      input.orgId,
      input.roomId,
      input.contactKey,
      input.contactLabel,
      (input.contactName ?? "").slice(0, 80),
      (input.contactPhone ?? "").replace(/\D/g, "").slice(0, 15),
      input.direction,
      hidden.text,
      hidden.redactions,
      input.direction === "in" ? "received" : "sent"
    ]
  );
}

/** Completa nombre o teléfono en los mensajes ya guardados de ese contacto. */
export async function rememberContact(q: Queryable, input: {
  orgId: string;
  roomId: string;
  contactKey: string;
  name?: string;
  phone?: string;
}): Promise<void> {
  const name = (input.name ?? "").trim().slice(0, 80);
  const phone = (input.phone ?? "").replace(/\D/g, "").slice(0, 15);
  if (!name && !phone) return;
  await q.query(
    `UPDATE whatsapp_message
     SET contact_name = CASE WHEN $4 <> '' AND contact_name = '' THEN $4 ELSE contact_name END,
         contact_phone = CASE WHEN $5 <> '' AND contact_phone = '' THEN $5 ELSE contact_phone END
     WHERE org_id = $1 AND room_id = $2 AND contact_key = $3`,
    [input.orgId, input.roomId, input.contactKey, name, phone]
  );
}

export async function listLidKeys(q: Queryable, orgId: string, roomId: string): Promise<string[]> {
  const rows = await q.query<{ contact_key: string }>(
    `SELECT DISTINCT contact_key FROM whatsapp_message
     WHERE org_id = $1 AND room_id = $2 AND contact_key LIKE '%@lid' AND contact_phone = ''`,
    [orgId, roomId]
  );
  return rows.map((row) => row.contact_key);
}

export async function replyMessage(
  q: Queryable,
  actor: Actor,
  roomId: string,
  input: { contactKey: string; text: string },
  now = new Date()
): Promise<WhatsappMessage> {
  const { room: current } = await room(q, actor, roomId, "write");
  const prior = await q.query<MessageRow>(
    `SELECT * FROM whatsapp_message WHERE org_id = $1 AND room_id = $2 AND contact_key = $3 ORDER BY created_at DESC`,
    [current.org_id, current.id, input.contactKey]
  );
  const inbound = prior.find((row) => row.direction === "in");
  const lastOut = prior.find((row) => row.direction === "out");
  const decision = canReply({
    hasInbound: Boolean(inbound),
    lastOutboundAt: lastOut ? new Date(lastOut.created_at) : null,
    now,
    text: input.text
  });
  if (!decision.ok) throw badRequest("whatsapp_reply", decision.reason);
  const live = input.contactKey.includes("@");
  const sentId = live ? await link.sendText(current.id, input.contactKey, decision.text) : undefined;
  const hidden = opacify(decision.text);
  const row = await insert(q, {
    id: live && sentId ? `wa:${input.contactKey}:${sentId}` : undefined,
    orgId: current.org_id,
    roomId: current.id,
    contactKey: input.contactKey,
    contactLabel: inbound?.contact_label ?? "Contacto",
    contactName: inbound?.contact_name ?? "",
    contactPhone: inbound?.contact_phone ?? "",
    direction: "out",
    text: hidden.text,
    redactions: hidden.redactions,
    status: "sent"
  });
  return toDto(row);
}

async function insert(q: Queryable, input: {
  id?: string; orgId: string; roomId: string; contactKey: string; contactLabel: string;
  contactName?: string; contactPhone?: string;
  direction: "in" | "out"; text: string; redactions: number; status: "received" | "sent";
}): Promise<MessageRow> {
  const id = input.id ?? newId();
  const [row] = await q.query<MessageRow>(
    `INSERT INTO whatsapp_message (id, org_id, room_id, contact_key, contact_label, contact_name, contact_phone, direction, agent_text, redactions, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     ON CONFLICT (id) DO NOTHING
     RETURNING *`,
    [
      id, input.orgId, input.roomId, input.contactKey, input.contactLabel,
      (input.contactName ?? "").slice(0, 80), (input.contactPhone ?? "").replace(/\D/g, "").slice(0, 15),
      input.direction, input.text, input.redactions, input.status
    ]
  );
  if (row) return row;
  const [existing] = await q.query<MessageRow>("SELECT * FROM whatsapp_message WHERE id = $1", [id]);
  return existing!;
}
