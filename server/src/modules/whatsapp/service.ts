import type { Queryable } from "../../lib/db.ts";
import { badRequest } from "../../lib/errors.ts";
import { newId } from "../../lib/ids.ts";
import { requireRoomAccess, type RoomAction } from "../../lib/access.ts";
import type { Actor } from "../../lib/principal.ts";
import { canReply, contactKey, contactLabel, messageCard, opacify } from "./opacify.ts";

export interface WhatsappMessage {
  id: string;
  contactKey: string;
  contactLabel: string;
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
    `SELECT * FROM whatsapp_message WHERE org_id = $1 AND room_id = $2 ORDER BY created_at ASC LIMIT 200`,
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
    direction: "in",
    text: hidden.text,
    redactions: hidden.redactions,
    status: "received"
  });
  return toDto(row);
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
  const hidden = opacify(decision.text);
  const row = await insert(q, {
    orgId: current.org_id,
    roomId: current.id,
    contactKey: input.contactKey,
    contactLabel: inbound?.contact_label ?? "Contacto",
    direction: "out",
    text: hidden.text,
    redactions: hidden.redactions,
    status: "sent"
  });
  return toDto(row);
}

async function insert(q: Queryable, input: {
  orgId: string; roomId: string; contactKey: string; contactLabel: string;
  direction: "in" | "out"; text: string; redactions: number; status: "received" | "sent";
}): Promise<MessageRow> {
  const [row] = await q.query<MessageRow>(
    `INSERT INTO whatsapp_message (id, org_id, room_id, contact_key, contact_label, direction, agent_text, redactions, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     RETURNING *`,
    [newId(), input.orgId, input.roomId, input.contactKey, input.contactLabel, input.direction, input.text, input.redactions, input.status]
  );
  return row!;
}
