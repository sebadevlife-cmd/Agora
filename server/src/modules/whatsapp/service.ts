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
     WHERE org_id = $1 AND room_id = $2
       AND (contact_key = $3 OR ($5 <> '' AND contact_phone = $5))`,
    [input.orgId, input.roomId, input.contactKey, name, phone]
  );
}

export interface LeadInput {
  phone: string;
  name: string;
  course: string;
}

/** Una línea por persona: teléfono, nombre, curso. La primera fila puede ser el encabezado. */
export function parseLeadList(raw: string): { leads: LeadInput[]; skipped: number } {
  const lines = raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const header = Boolean(lines[0] && /tel[eé]fono|phone|nombre|name|curso|course/i.test(lines[0]) && !/\d{8,}/.test(lines[0]));
  const leads: LeadInput[] = [];
  const seen = new Set<string>();
  let skipped = 0;
  for (const line of lines.slice(header ? 1 : 0)) {
    const cells = line.split(/[;\t]/);
    const cols = (cells.length > 1 ? cells : line.split(",")).map((cell) => cell.trim());
    const phone = (cols[0] ?? "").replace(/\D/g, "");
    if (!/^\d{8,15}$/.test(phone) || seen.has(phone)) {
      skipped += 1;
      continue;
    }
    seen.add(phone);
    leads.push({
      phone,
      name: (cols[1] ?? "").slice(0, 80),
      course: cols.slice(2).join(", ").slice(0, 120)
    });
  }
  return { leads, skipped };
}

export function fillLeadMessage(template: string, lead: LeadInput): string {
  return template
    .replaceAll("{nombre}", lead.name)
    .replaceAll("{name}", lead.name)
    .replaceAll("{curso}", lead.course)
    .replaceAll("{course}", lead.course)
    .replaceAll("{telefono}", lead.phone)
    .replaceAll("{phone}", lead.phone)
    .trim();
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

/** Un solo WhatsApp a un número que la persona de la sala ya pidió. No abre una campaña. */
export async function sendDirect(
  q: Queryable,
  actor: Actor,
  roomId: string,
  input: { to: string; text: string }
): Promise<{ sent: true; messageId: string | null }> {
  const { room: current } = await room(q, actor, roomId, "write");
  const digits = input.to.replace(/\D/g, "");
  if (digits.length < 8 || digits.length > 15) throw badRequest("whatsapp_phone", "El teléfono tiene que tener entre 8 y 15 dígitos.");
  const text = input.text.trim();
  if (!text) throw badRequest("whatsapp_empty", "Escribe el mensaje.");
  if (link.status(current.id).status !== "connected") throw badRequest("whatsapp_offline", "WhatsApp no está conectado en esta sala.");
  const jid = `${digits}@s.whatsapp.net`;
  const sentId = await link.sendText(current.id, jid, text);
  const hidden = opacify(text);
  await insert(q, {
    id: sentId ? `wa:${jid}:${sentId}` : undefined,
    orgId: current.org_id,
    roomId: current.id,
    contactKey: jid,
    contactLabel: `+${digits}`,
    contactPhone: digits,
    direction: "out",
    text: hidden.text,
    redactions: hidden.redactions,
    status: "sent"
  });
  return { sent: true, messageId: sentId ?? null };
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

export interface WhatsappLead {
  id: string;
  phone: string;
  name: string;
  course: string;
  status: "pending" | "sent" | "failed";
  detail: string;
  createdAt: string;
}

interface LeadRow {
  id: string;
  org_id: string;
  room_id: string;
  phone: string;
  name: string;
  course: string;
  message: string;
  status: "pending" | "sent" | "failed";
  detail: string;
  created_at: Date;
}

const toLead = (row: LeadRow): WhatsappLead => ({
  id: row.id,
  phone: row.phone,
  name: row.name,
  course: row.course,
  status: row.status,
  detail: row.detail,
  createdAt: new Date(row.created_at).toISOString()
});

export async function listLeads(q: Queryable, actor: Actor, roomId: string): Promise<WhatsappLead[]> {
  const { room: current } = await room(q, actor, roomId, "read");
  const rows = await q.query<LeadRow>(
    `SELECT * FROM whatsapp_lead WHERE org_id = $1 AND room_id = $2 ORDER BY created_at DESC LIMIT 100`,
    [current.org_id, current.id]
  );
  return rows.map(toLead);
}

export async function queueReactivation(
  q: Queryable,
  actor: Actor,
  roomId: string,
  input: { list: string; text: string }
): Promise<{ queued: number; skipped: number }> {
  const { room: current } = await room(q, actor, roomId, "write");
  if (link.status(current.id).status !== "connected") {
    throw badRequest("whatsapp_offline", "Conecta WhatsApp antes de reactivar.");
  }
  const template = input.text.trim();
  if (!template) throw badRequest("whatsapp_empty", "Escribe el mensaje.");
  if (template.length > 1000) throw badRequest("whatsapp_reply", "La respuesta supera los 1000 caracteres.");
  const parsed = parseLeadList(input.list);
  if (!parsed.leads.length) throw badRequest("whatsapp_leads", "No hay teléfonos válidos en la lista.");
  if (parsed.leads.length > 100) throw badRequest("whatsapp_leads", "La lista supera las 100 personas. Divídela y envía de a una parte.");
  for (const lead of parsed.leads) {
    const message = fillLeadMessage(template, lead);
    if (!message) continue;
    await q.query(
      `INSERT INTO whatsapp_lead (id, org_id, room_id, phone, name, course, message, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending')`,
      [newId(), current.org_id, current.id, lead.phone, lead.name, lead.course, message]
    );
    if (lead.name) {
      await rememberContact(q, { orgId: current.org_id, roomId: current.id, contactKey: `${lead.phone}@s.whatsapp.net`, name: lead.name, phone: lead.phone });
    }
  }
  resumeReactivation(q);
  return { queued: parsed.leads.length, skipped: parsed.skipped };
}

let draining: Promise<void> | null = null;

export function resumeReactivation(q: Queryable): void {
  draining = (draining ?? Promise.resolve()).then(() => drainReactivation(q)).catch(() => undefined);
}

async function drainReactivation(q: Queryable): Promise<void> {
  for (;;) {
    const [lead] = await q.query<LeadRow>(
      `SELECT * FROM whatsapp_lead WHERE status = 'pending' ORDER BY created_at LIMIT 1`
    );
    if (!lead) return;
    if (link.status(lead.room_id).status !== "connected") return;
    const [chat] = await q.query<{ contact_key: string }>(
      `SELECT contact_key FROM whatsapp_message
       WHERE org_id = $1 AND room_id = $2 AND contact_phone = $3
       ORDER BY created_at DESC LIMIT 1`,
      [lead.org_id, lead.room_id, lead.phone]
    );
    const jid = chat?.contact_key ?? `${lead.phone}@s.whatsapp.net`;
    try {
      const sentId = await link.sendText(lead.room_id, jid, lead.message);
      const hidden = opacify(lead.message);
      await insert(q, {
        id: sentId ? `wa:${jid}:${sentId}` : undefined,
        orgId: lead.org_id,
        roomId: lead.room_id,
        contactKey: jid,
        contactLabel: lead.name || "Contacto",
        contactName: lead.name,
        contactPhone: lead.phone,
        direction: "out",
        text: hidden.text,
        redactions: hidden.redactions,
        status: "sent"
      });
      await q.query(
        `UPDATE whatsapp_lead SET status = 'sent', sent_at = now(), detail = '' WHERE id = $1`,
        [lead.id]
      );
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error ? String((error as { code: unknown }).code) : "";
      if (code === "whatsapp_offline") return;
      const detail = error instanceof Error ? error.message.slice(0, 200) : "No se pudo enviar.";
      await q.query(`UPDATE whatsapp_lead SET status = 'failed', detail = $2 WHERE id = $1`, [lead.id, detail]);
    }
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
}
