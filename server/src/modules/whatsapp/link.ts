import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { badRequest } from "../../lib/errors.ts";
import type { Queryable } from "../../lib/db.ts";
import { contactLabel, phoneFromJid } from "./opacify.ts";

const authRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../.data/wa-auth");

export interface LinkView {
  status: "disconnected" | "starting" | "qr" | "connected";
  saved: boolean;
  qr?: string;
  code?: string;
  detail?: string;
}

interface RoomRef {
  id: string;
  orgId: string;
}

interface LooseKey {
  id?: string | null;
  remoteJid?: string | null;
  remoteJidAlt?: string | null;
  fromMe?: boolean | null;
}

interface LooseMessage {
  key?: LooseKey | null;
  pushName?: string | null;
  message?: Record<string, unknown> | null;
  messageTimestamp?: number | LongLike | null;
}

interface LongLike {
  toString(): string;
}

interface Socket {
  ev: { on: (event: string, listener: (payload: any) => void) => void };
  sendMessage: (jid: string, content: { text: string }) => Promise<{ key?: { id?: string | null } } | undefined>;
  requestPairingCode: (phoneNumber: string) => Promise<string>;
  logout: () => Promise<void>;
  end: (error?: Error) => void;
  signalRepository?: { lidMapping?: { getPNForLID?: (lid: string) => Promise<string | null> } };
}

interface Session {
  roomId: string;
  orgId: string;
  dir: string;
  db: Queryable;
  status: LinkView["status"];
  qr?: string;
  code?: string;
  detail?: string;
  stop: boolean;
  generation: number;
  sock?: Socket;
  names: Map<string, string>;
  phones: Map<string, string>;
  waiters: Array<() => void>;
  restarting: boolean;
  paired: boolean;
  credsWritten: Promise<void>;
}

const sessions = new Map<string, Session>();

const silent = {
  level: "silent",
  info() {},
  debug() {},
  warn() {},
  error() {},
  trace() {},
  fatal() {},
  child() { return silent; }
};

function authDir(roomId: string): string {
  return path.join(authRoot, roomId);
}

function saved(roomId: string): boolean {
  return existsSync(path.join(authDir(roomId), "creds.json"));
}

function registered(roomId: string): boolean {
  try {
    return /"registered"\s*:\s*true/.test(readFileSync(path.join(authDir(roomId), "creds.json"), "utf8"));
  } catch {
    return false;
  }
}

function viewOf(link: Session | undefined, roomId: string): LinkView {
  const status = link?.status ?? "disconnected";
  const view: LinkView = { status, saved: saved(roomId) };
  if (link?.qr && status === "qr" && !link.code) view.qr = link.qr;
  if (link?.code && status !== "connected") view.code = link.code;
  if (link?.detail) view.detail = link.detail;
  return view;
}

function notify(link: Session) {
  if (link.status === "starting") return;
  const waiters = link.waiters;
  link.waiters = [];
  for (const waiter of waiters) waiter();
}

function waitUntilReady(link: Session, ms: number): Promise<void> {
  if (link.status !== "starting") return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      link.waiters = link.waiters.filter((waiter) => waiter !== done);
      resolve();
    }, ms);
    link.waiters.push(done);
  });
}

/** Tras un reinicio, vuelve a abrir las sesiones ya vinculadas. No bloquea el arranque. */
export async function resumeSaved(db: Queryable): Promise<void> {
  let names: string[] = [];
  try {
    names = readdirSync(authRoot).filter((name) => registered(name));
  } catch {
    return;
  }
  for (const id of names) {
    const [room] = await db.query<{ id: string; org_id: string }>("SELECT id, org_id FROM room WHERE id = $1", [id]);
    if (room) void connect(db, { id: room.id, orgId: room.org_id }).catch(() => undefined);
  }
}

/** Abre la sesión de este cuarto. Si ya estaba vinculada, no pide otro código. */
export async function connect(db: Queryable, room: RoomRef): Promise<LinkView> {
  let link = sessions.get(room.id);
  if (!link || link.stop) {
    link = {
      roomId: room.id,
      orgId: room.orgId,
      dir: authDir(room.id),
      db,
      status: "starting",
      stop: false,
      generation: 0,
      names: new Map(),
      phones: new Map(),
      waiters: [],
      restarting: false,
      paired: registered(room.id),
      credsWritten: Promise.resolve()
    };
    sessions.set(room.id, link);
    void applyStoredPhones(link);
    void openSocket(link);
  } else {
    link.db = db;
    if (!link.sock && link.status === "disconnected") {
      link.stop = false;
      link.detail = undefined;
      link.status = "starting";
      void openSocket(link);
    }
  }
  await waitUntilReady(link, 20_000);
  return viewOf(link, room.id);
}

/** Código de 8 letras para vincular sin QR. El teléfono lo escribe en Dispositivos vinculados. */
export async function pair(db: Queryable, room: RoomRef, phone: string): Promise<LinkView> {
  const digits = phone.replace(/\D/g, "");
  if (digits.length < 8 || digits.length > 15) {
    throw badRequest("whatsapp_phone", "Escribe el teléfono con código de país, solo números.");
  }
  const current = await connect(db, room);
  if (current.status === "connected") return current;
  const link = sessions.get(room.id);
  if (!link?.sock || link.status !== "qr") {
    throw badRequest("whatsapp_offline", "No pude abrir el vínculo. Prueba de nuevo en un momento.");
  }
  try {
    const raw = await Promise.race([
      link.sock.requestPairingCode(digits),
      new Promise<string>((_, reject) => setTimeout(() => reject(new Error("timeout")), 12_000))
    ]);
    link.code = raw.length === 8 ? `${raw.slice(0, 4)}-${raw.slice(4)}` : raw;
    link.qr = undefined;
    link.detail = "En el teléfono: WhatsApp, Dispositivos vinculados, Vincular con el número de teléfono. Escribe este código.";
    return viewOf(link, room.id);
  } catch {
    throw badRequest("whatsapp_pair", "No pude generar el código. Desconecta y pide otro.");
  }
}

export function status(roomId: string): LinkView {
  return viewOf(sessions.get(roomId), roomId);
}

export async function disconnect(roomId: string): Promise<LinkView> {
  const link = sessions.get(roomId);
  if (link) {
    link.stop = true;
    link.generation += 1;
    const sock = link.sock;
    link.sock = undefined;
    try { await sock?.logout(); } catch { /* la sesión ya estaba cerrada */ }
    try { sock?.end(undefined); } catch { /* el socket ya no existe */ }
    link.code = undefined;
    sessions.delete(roomId);
  }
  rmSync(authDir(roomId), { recursive: true, force: true });
  return { status: "disconnected", saved: false };
}

export async function sendText(roomId: string, jid: string, text: string): Promise<string | undefined> {
  const link = sessions.get(roomId);
  if (!link?.sock || link.status !== "connected") {
    throw badRequest("whatsapp_offline", "Conecta WhatsApp antes de responder.");
  }
  try {
    const sent = await link.sock.sendMessage(jid, { text });
    return sent?.key?.id ?? undefined;
  } catch {
    throw badRequest("whatsapp_send", "No se pudo enviar. Conecta de nuevo y reintenta.");
  }
}

async function openSocket(link: Session): Promise<void> {
  const generation = ++link.generation;
  try {
    const baileys = await import("@whiskeysockets/baileys");
    const qrcode = await import("qrcode");
    const toDataURL = qrcode.toDataURL ?? qrcode.default?.toDataURL;
    if (!toDataURL) throw new Error("qr");
    const makeWASocket = baileys.default;
    const { state, saveCreds } = await baileys.useMultiFileAuthState(link.dir);
    link.credsWritten = saveCreds().catch(() => undefined);
    await link.credsWritten;
    if (state.creds.registered) link.paired = true;
    let version: [number, number, number] | undefined;
    try {
      version = (await baileys.fetchLatestWaWebVersion()).version;
    } catch {
      version = undefined;
    }
    const sock = makeWASocket({
      auth: state,
      ...(version ? { version } : {}),
      browser: baileys.Browsers.ubuntu("Chrome"),
      printQRInTerminal: false,
      markOnlineOnConnect: false,
      syncFullHistory: false,
      qrTimeout: 180_000,
      logger: silent
    }) as Socket;
    if (generation !== link.generation || link.stop) {
      try { sock.end(undefined); } catch { /* se pidió cerrar antes de abrir */ }
      return;
    }
    link.sock = sock;
    sock.ev.on("creds.update", () => {
      link.credsWritten = saveCreds().catch(() => undefined);
    });
    sock.ev.on("connection.update", (update: { connection?: string; qr?: string; isNewLogin?: boolean; lastDisconnect?: { error?: { output?: { statusCode?: number } } } }) => {
      if (generation !== link.generation || link.stop) return;
      void onConnection(link, generation, update, toDataURL, baileys.DisconnectReason.loggedOut, baileys.DisconnectReason.restartRequired);
    });
    sock.ev.on("messages.upsert", (event: { messages?: LooseMessage[] }) => {
      if (generation !== link.generation) return;
      void ingest(link, event.messages ?? []);
    });
    sock.ev.on("messaging-history.set", (event: { chats?: { id?: string; name?: string }[]; contacts?: { id?: string; name?: string; notify?: string }[]; messages?: LooseMessage[]; lidPnMappings?: { lid?: string; pn?: string }[] }) => {
      if (generation !== link.generation) return;
      setImmediate(() => {
        void (async () => {
          try {
            rememberNames(link, event.chats ?? [], event.contacts ?? []);
            for (const contact of event.contacts ?? []) await rememberContactName(link, contact.id, contact.name || contact.notify);
            for (const mapping of event.lidPnMappings ?? []) await rememberPhone(link, mapping.lid, mapping.pn);
            await ingest(link, latest(event.messages ?? [], 40));
            await resolveKnownLids(link);
          } catch {
            // Un historial enorme no puede tirar el servidor.
          }
        })();
      });
    });
    const learnContacts = (contacts: { id?: string; name?: string; notify?: string }[]) => {
      rememberNames(link, [], contacts);
      for (const contact of contacts) void rememberContactName(link, contact.id, contact.name || contact.notify);
    };
    sock.ev.on("contacts.upsert", (contacts: { id?: string; name?: string; notify?: string }[]) => {
      if (generation !== link.generation) return;
      learnContacts(contacts);
    });
    sock.ev.on("contacts.update", (contacts: { id?: string; name?: string; notify?: string }[]) => {
      if (generation !== link.generation) return;
      learnContacts(contacts);
    });
    sock.ev.on("lid-mapping.update", (mapping: { lid?: string; pn?: string }) => {
      if (generation !== link.generation) return;
      void rememberPhone(link, mapping.lid, mapping.pn);
    });
  } catch {
    if (generation !== link.generation || link.stop) return;
    link.sock = undefined;
    link.status = "disconnected";
    link.detail = "No se pudo abrir la conexión.";
    notify(link);
  }
}

async function onConnection(
  link: Session,
  generation: number,
  update: { connection?: string; qr?: string; isNewLogin?: boolean; lastDisconnect?: { error?: { output?: { statusCode?: number } } } },
  toDataURL: (text: string) => Promise<string>,
  loggedOut: number,
  restartRequired: number
) {
  if (update.isNewLogin) {
    link.paired = true;
    link.qr = undefined;
    link.status = "starting";
    link.detail = "Código aceptado. Estoy confirmando el vínculo: no escanees otro.";
    notify(link);
  }
  if (update.qr && !link.paired) {
    link.qr = await toDataURL(update.qr);
    link.status = "qr";
    link.detail = undefined;
    notify(link);
  }
  if (update.connection === "open") {
    link.paired = true;
    link.status = "connected";
    link.qr = undefined;
    link.code = undefined;
    link.detail = undefined;
    notify(link);
    void resolveKnownLids(link);
  }
  if (update.connection === "close") {
    const code = update.lastDisconnect?.error?.output?.statusCode;
    console.info(JSON.stringify({ wa: "link", code: code ?? null, paired: link.paired }));
    link.sock = undefined;
    if (!link.paired) link.code = undefined;
    if (link.stop || code === loggedOut) {
      link.qr = undefined;
      link.paired = false;
      link.status = "disconnected";
      link.detail = code === loggedOut ? "WhatsApp cerró la sesión. Vuelve a conectar." : undefined;
      if (code === loggedOut) rmSync(link.dir, { recursive: true, force: true });
      notify(link);
      return;
    }
    link.qr = undefined;
    link.status = "starting";
    if (link.paired || code === restartRequired) {
      link.detail = "Código aceptado. Estoy confirmando el vínculo: no escanees otro.";
    }
    if (!link.restarting) {
      link.restarting = true;
      const wait = code === restartRequired || link.paired ? 0 : 800;
      setTimeout(() => {
        void finishRestart(link, generation);
      }, wait);
    }
    notify(link);
  }
}

async function finishRestart(link: Session, generation: number) {
  try {
    await link.credsWritten;
  } catch {
    // Si la credencial no llegó a disco, el siguiente intento genera otra.
  }
  link.restarting = false;
  if (!link.stop && generation === link.generation) void openSocket(link);
}

function rememberNames(link: Session, chats: { id?: string; name?: string }[], contacts: { id?: string; name?: string; notify?: string }[]) {
  for (const chat of chats) if (chat.id && chat.name) link.names.set(chat.id, chat.name);
  for (const contact of contacts) {
    const name = contact.name || contact.notify;
    if (contact.id && name) link.names.set(contact.id, name);
  }
}

async function ingest(link: Session, messages: LooseMessage[]) {
  const { recordLive, rememberContact } = await import("./service.ts");
  for (const message of messages) {
    const jid = address(message.key);
    const text = describeMessage(message.message).trim().slice(0, 2000);
    if (!jid || !text) continue;
    const phone = phoneFromJid(message.key?.remoteJid ?? "") || phoneFromJid(message.key?.remoteJidAlt ?? "") || link.phones.get(jid) || "";
    const name = displayName(link, jid, message.pushName ?? undefined);
    if (phone) link.phones.set(jid, phone);
    const waId = message.key?.id;
    try {
      await recordLive(link.db, {
        id: waId ? `wa:${jid}:${waId}` : undefined,
        orgId: link.orgId,
        roomId: link.roomId,
        contactKey: jid,
        contactLabel: labelFor(link, jid, message.pushName ?? undefined),
        contactName: name,
        contactPhone: phone,
        direction: message.key?.fromMe ? "out" : "in",
        text
      });
      if (name || phone) await rememberContact(link.db, { orgId: link.orgId, roomId: link.roomId, contactKey: jid, name, phone });
    } catch {
      // Un mensaje mal formado no corta la sesión.
    }
  }
}

async function rememberPhone(link: Session, lid?: string, pn?: string) {
  const phone = phoneFromJid(pn ?? "");
  if (!lid || !phone) return;
  link.phones.set(lid, phone);
  const { rememberContact } = await import("./service.ts");
  await rememberContact(link.db, { orgId: link.orgId, roomId: link.roomId, contactKey: lid, phone });
}

async function rememberContactName(link: Session, jid?: string, name?: string) {
  const clean = (name ?? "").trim();
  if (!jid || !clean || clean === "Contacto") return;
  link.names.set(jid, clean.slice(0, 80));
  const phone = phoneFromJid(jid);
  if (phone) link.names.set(phone, clean.slice(0, 80));
  const { rememberContact } = await import("./service.ts");
  await rememberContact(link.db, { orgId: link.orgId, roomId: link.roomId, contactKey: jid, name: clean.slice(0, 80), phone });
}

function readStoredPhones(dir: string): Map<string, string> {
  const phones = new Map<string, string>();
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    return phones;
  }
  for (const name of names) {
    const match = /^lid-mapping-(\d+)_reverse\.json$/.exec(name);
    if (!match?.[1]) continue;
    try {
      const digits = String(JSON.parse(readFileSync(path.join(dir, name), "utf8"))).replace(/\D/g, "");
      if (/^\d{8,15}$/.test(digits)) phones.set(match[1], digits);
    } catch {
      // Un archivo de mapeo ilegible no impide mostrar el resto.
    }
  }
  return phones;
}

async function applyStoredPhones(link: Session) {
  const phones = readStoredPhones(link.dir);
  if (!phones.size) return;
  const { listLidKeys, rememberContact } = await import("./service.ts");
  const keys = await listLidKeys(link.db, link.orgId, link.roomId);
  for (const key of keys) {
    const user = key.split("@")[0]?.split(":")[0] ?? "";
    const phone = phones.get(user);
    if (!phone) continue;
    link.phones.set(key, phone);
    await rememberContact(link.db, { orgId: link.orgId, roomId: link.roomId, contactKey: key, phone });
  }
}

async function resolveKnownLids(link: Session) {
  await applyStoredPhones(link);
  const lookup = link.sock?.signalRepository?.lidMapping?.getPNForLID;
  if (!lookup) return;
  const { listLidKeys } = await import("./service.ts");
  const keys = await listLidKeys(link.db, link.orgId, link.roomId);
  for (const key of keys) {
    try {
      const pn = await lookup(key);
      if (pn) await rememberPhone(link, key, pn);
    } catch {
      // Un identificador sin teléfono no corta la sesión.
    }
  }
}

function address(key?: LooseKey | null): string | undefined {
  const primary = key?.remoteJid ?? "";
  const alt = key?.remoteJidAlt ?? "";
  const usable = (jid: string) => jid.endsWith("@s.whatsapp.net") || jid.endsWith("@g.us") || jid.endsWith("@lid");
  if (usable(primary)) return primary;
  if (usable(alt)) return alt;
  return undefined;
}

function displayName(link: Session, jid: string, pushName?: string): string {
  const phone = link.phones.get(jid) || phoneFromJid(jid);
  const known = link.names.get(jid) || (phone ? link.names.get(phone) || "" : "");
  if (jid.endsWith("@g.us")) return known.slice(0, 80);
  const raw = (known || pushName || "").trim();
  if (!raw || raw === "Contacto") return "";
  return raw.slice(0, 80);
}

function labelFor(link: Session, jid: string, pushName?: string): string {
  const known = link.names.get(jid);
  if (jid.endsWith("@g.us")) return (known || "Grupo").slice(0, 80);
  const user = jid.split("@")[0]?.split(":")[0] ?? "";
  return contactLabel(known || pushName || "", user).slice(0, 80);
}

function latest(messages: LooseMessage[], count: number): LooseMessage[] {
  return messages.length <= count ? messages : messages.slice(0, count);
}

function stamp(message: LooseMessage): number {
  const value = Number(message.messageTimestamp ?? 0);
  return Number.isFinite(value) ? value : 0;
}

function describeMessage(message?: Record<string, unknown> | null): string {
  if (!message) return "";
  const wrapped = message.ephemeralMessage ?? message.viewOnceMessage ?? message.viewOnceMessageV2 ?? message.documentWithCaptionMessage;
  const inner = wrapped && typeof wrapped === "object" && "message" in wrapped
    ? (wrapped as { message?: Record<string, unknown> }).message ?? message
    : message;
  if (typeof inner.conversation === "string") return inner.conversation;
  const extended = inner.extendedTextMessage as { text?: string } | undefined;
  if (extended?.text) return extended.text;
  const image = inner.imageMessage as { caption?: string } | undefined;
  if (image) return image.caption || "Foto";
  const video = inner.videoMessage as { caption?: string } | undefined;
  if (video) return video.caption || "Video";
  if (inner.audioMessage) return "Audio";
  const document = inner.documentMessage as { fileName?: string } | undefined;
  if (document) return document.fileName || "Archivo";
  if (inner.stickerMessage) return "Sticker";
  if (inner.contactMessage) return "Contacto";
  if (inner.locationMessage) return "Ubicación";
  return "";
}
