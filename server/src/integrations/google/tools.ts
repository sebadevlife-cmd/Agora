import { createHash } from "node:crypto";
import { z } from "zod";
import { badRequest, notFound } from "../../lib/errors.ts";
import { requireRoomAccess } from "../../lib/access.ts";
import { getDrive } from "../../modules/drive/module.ts";
import { registerTool, type ToolContext } from "../../modules/tools/registry.ts";
import { onceExternal, toolAccess } from "./delegate.ts";
import { DriveLinks, formatCitations } from "./drive.ts";
import { exportArtifact } from "./export.ts";
import { googleFor } from "./integration.ts";
import { createRoomMeeting } from "./meet.ts";
import { linkedFolder, roomHumanEmails } from "./rooms.ts";

const links = (ctx: ToolContext) => new DriveLinks(googleFor(ctx.env));
const MAX_BODY = 8000;

// --- Drive ------------------------------------------------------------------

registerTool({
  id: "google_drive.search",
  name: "Buscar en Google Drive vinculado",
  description: "Busca en el contenido indexado de las carpetas y archivos de Google Drive vinculados a la sala. Devuelve fragmentos con cita (documento, sección/página/diapositiva, revisión y enlace).",
  category: "google",
  risk: "read",
  input: z.object({ query: z.string().trim().min(1).max(500), limit: z.number().int().min(1).max(20).default(6) }),
  async handler(input, ctx) {
    const results = await links(ctx).searchRoom(ctx.db, ctx.roomId, input.query, input.limit);
    return { data: { results, citations: formatCitations(results) }, summary: `${results.length} fragmento(s) de Google Drive para «${input.query}».` };
  }
});

registerTool({
  id: "google_drive.list_links",
  name: "Ver lo vinculado de Google Drive",
  description: "Lista las carpetas, archivos y unidades compartidas de Google Drive vinculados a la sala y su estado de indexación.",
  category: "google",
  risk: "read",
  input: z.object({}),
  async handler(_input, ctx) {
    const list = await links(ctx).list(ctx.db, ctx.actor, ctx.roomId);
    return { data: { links: list }, summary: `${list.length} vínculo(s) de Google Drive.` };
  }
});

registerTool({
  id: "google_docs.export_artifact",
  name: "Exportar la pieza a Google",
  description: "Exporta una versión de la pieza a Google Docs (documentos, planes), Slides (presentaciones) o Sheets (presupuestos, KPI). Si ya se exportó, actualiza el mismo archivo.",
  category: "google",
  risk: "external",
  defaultEnabled: true,
  defaultRequiresApproval: true,
  input: z.object({
    artifactId: z.string().uuid().optional(),
    revisionId: z.string().uuid().optional(),
    target: z.enum(["docs", "slides", "sheets"]).optional(),
    folderId: z.string().max(200).optional(),
    title: z.string().min(1).max(200).optional()
  }),
  async handler(input, ctx) {
    const result = await exportArtifact(ctx, input);
    return {
      data: result,
      artifactId: result.export.artifactId,
      revisionId: result.export.revisionId,
      summary: `${result.updated ? "Actualicé" : "Creé"} «${result.export.title}» en Google ${result.export.target === "docs" ? "Docs" : result.export.target === "slides" ? "Slides" : "Sheets"}.`
    };
  }
});

registerTool({
  id: "google_drive.save_file",
  name: "Guardar un archivo en Google Drive",
  description: "Sube una copia de un archivo del Drive de la sala a una carpeta de Google Drive vinculada (o a Mi unidad de la persona).",
  category: "google",
  risk: "external",
  defaultEnabled: true,
  defaultRequiresApproval: true,
  input: z.object({ fileId: z.string().uuid(), folderId: z.string().max(200).optional(), name: z.string().min(1).max(200).optional() }),
  async handler(input, ctx) {
    const drive = getDrive();
    if (!drive) throw notFound("El Drive de la sala no está disponible.");
    const file = await drive.get(ctx.db, ctx.actor, ctx.roomId, input.fileId);
    const parents = await linkedFolder(ctx.db, ctx.roomId, input.folderId);
    const access = await toolAccess(ctx, ["drive_write"]);
    const google = googleFor(ctx.env);
    const marker = createHash("sha256").update(`${ctx.idempotencyKey}`).digest("hex").slice(0, 32);
    const created = await onceExternal(ctx.db, {
      orgId: ctx.actor.orgId, roomId: ctx.roomId, kind: "drive.save_file", key: ctx.idempotencyKey, actor: ctx.actor.principal, onBehalfOf: access.actingUserId
    }, async () => {
      const prior = await google.api.findByAppProperty(access.token, "agoraSave", marker);
      if (prior) return prior;
      const [row] = await ctx.db.query<{ storage_key: string }>("SELECT storage_key FROM drive_file WHERE id = $1 AND room_id = $2", [file.id, ctx.roomId]);
      const stream = await drive.storage.read(row!.storage_key);
      const parts: Buffer[] = [];
      for await (const chunk of stream) parts.push(chunk as Buffer);
      return google.api.createFile(access.token, {
        name: input.name ?? file.name, mimeType: file.mime, parents, content: Buffer.concat(parts), contentType: file.mime,
        appProperties: { agoraSave: marker, agoraRoom: ctx.roomId }
      });
    });
    return { data: { googleFileId: created.id, webViewLink: created.webViewLink, name: created.name }, summary: `Guardé «${created.name}» en Google Drive.` };
  }
});

registerTool({
  id: "google_drive.share_file",
  name: "Compartir un archivo de Google con la sala",
  description: "Comparte un archivo de Google exportado o vinculado en la sala con las personas miembro (lector, comentarista o editor).",
  category: "google",
  risk: "publish",
  defaultEnabled: true,
  defaultRequiresApproval: true,
  input: z.object({
    googleFileId: z.string().min(1).max(200),
    role: z.enum(["reader", "commenter", "writer"]).default("reader"),
    memberIds: z.array(z.string().uuid()).max(100).optional(),
    notify: z.boolean().default(true)
  }),
  async handler(input, ctx) {
    const known = await ctx.db.query(
      `SELECT 1 FROM google_export WHERE room_id = $1 AND google_file_id = $2
       UNION ALL SELECT 1 FROM google_item WHERE room_id = $1 AND google_file_id = $2
       UNION ALL SELECT 1 FROM google_link WHERE room_id = $1 AND google_id = $2 AND deleted_at IS NULL LIMIT 1`,
      [ctx.roomId, input.googleFileId]
    );
    if (!known.length) throw badRequest("google_file_not_in_room", "Sólo se pueden compartir archivos exportados o vinculados en esta sala.");
    const access = await toolAccess(ctx, ["drive_write"]);
    const members = (await roomHumanEmails(ctx.db, ctx.roomId))
      .filter((m) => m.id !== access.actingUserId && (!input.memberIds || input.memberIds.includes(m.id)));
    if (!members.length) throw badRequest("no_recipients", "No hay otras personas de la sala con quienes compartir.");
    const api = googleFor(ctx.env).api;
    const shared = await onceExternal(ctx.db, {
      orgId: ctx.actor.orgId, roomId: ctx.roomId, kind: "drive.share", key: ctx.idempotencyKey, actor: ctx.actor.principal, onBehalfOf: access.actingUserId
    }, async () => {
      for (const member of members) await api.share(access.token, input.googleFileId, member.email, input.role, input.notify);
      return { sharedWith: members.map((m) => ({ id: m.id, name: m.name })) };
    });
    return { data: { googleFileId: input.googleFileId, role: input.role, ...shared }, summary: `Compartí el archivo con ${shared.sharedWith.length} persona(s) de la sala.` };
  }
});

// --- Gmail ------------------------------------------------------------------

const splitAddress = (value: string) => {
  const match = /^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/.exec(value);
  return match ? { name: match[1]!.trim(), email: match[2]!.trim().toLowerCase() } : { name: "", email: value.trim().toLowerCase() };
};

registerTool({
  id: "gmail.search_threads",
  name: "Buscar en Gmail",
  description: "Busca hilos en el Gmail de la persona en cuyo nombre actúa el agente (sintaxis de búsqueda de Gmail). Devuelve asunto, remitente y extracto.",
  category: "google",
  risk: "read",
  defaultEnabled: false,
  input: z.object({ query: z.string().trim().min(1).max(500), limit: z.number().int().min(1).max(25).default(10) }),
  async handler(input, ctx) {
    const access = await toolAccess(ctx, ["gmail_read"]);
    const threads = await googleFor(ctx.env).api.searchThreads(access.token, input.query, input.limit);
    return {
      data: { threads: threads.map((t) => ({ ...t, from: splitAddress(t.from) })) },
      summary: `${threads.length} hilo(s) de Gmail para «${input.query}».`
    };
  }
});

registerTool({
  id: "gmail.read_thread",
  name: "Leer un hilo de Gmail",
  description: "Lee los mensajes de un hilo de Gmail (texto plano, recortado). Los datos personales se seudonimizan antes de enviarlos a un modelo externo.",
  category: "google",
  risk: "read",
  defaultEnabled: false,
  input: z.object({ threadId: z.string().min(1).max(200) }),
  async handler(input, ctx) {
    const access = await toolAccess(ctx, ["gmail_read"]);
    const thread = await googleFor(ctx.env).api.getThread(access.token, input.threadId);
    if (!thread) throw notFound("No encontramos ese hilo de Gmail.");
    return {
      data: {
        thread: {
          id: thread.id,
          subject: thread.subject,
          messages: thread.messages.map((m) => ({
            id: m.id, date: m.date, subject: m.subject, from: splitAddress(m.from), to: m.to.map(splitAddress), cc: m.cc.map(splitAddress),
            body: m.body.length > MAX_BODY ? `${m.body.slice(0, MAX_BODY)}…` : m.body
          }))
        }
      },
      summary: `Leí el hilo «${thread.subject}» (${thread.messages.length} mensaje(s)).`
    };
  }
});

const headerSafe = (value: string) => value.replace(/[\r\n]+/g, " ").trim();
const encodeHeader = (value: string) => (/^[\x20-\x7e]*$/.test(value) ? value : `=?UTF-8?B?${Buffer.from(value).toString("base64")}?=`);

export function buildMime(input: { from: string; to: string[]; cc?: string[]; subject: string; body: string; inReplyTo?: string }): string {
  const headers = [
    `From: ${headerSafe(input.from)}`,
    `To: ${input.to.map(headerSafe).join(", ")}`,
    ...(input.cc?.length ? [`Cc: ${input.cc.map(headerSafe).join(", ")}`] : []),
    `Subject: ${encodeHeader(headerSafe(input.subject))}`,
    ...(input.inReplyTo ? [`In-Reply-To: ${headerSafe(input.inReplyTo)}`, `References: ${headerSafe(input.inReplyTo)}`] : []),
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64"
  ];
  return `${headers.join("\r\n")}\r\n\r\n${Buffer.from(input.body).toString("base64").replace(/(.{76})/g, "$1\r\n")}`;
}

const mailInput = z.object({
  to: z.array(z.string().email()).min(1).max(50),
  cc: z.array(z.string().email()).max(50).optional(),
  subject: z.string().trim().min(1).max(300),
  body: z.string().min(1).max(50_000),
  threadId: z.string().max(200).optional()
});

registerTool({
  id: "gmail.create_draft",
  name: "Crear un borrador en Gmail",
  description: "Crea un borrador en el Gmail de la persona en cuyo nombre actúa el agente. No envía nada.",
  category: "google",
  risk: "write",
  defaultEnabled: false,
  input: mailInput,
  async handler(input, ctx) {
    const access = await toolAccess(ctx, ["gmail_compose"]);
    const raw = buildMime({ from: access.email, ...input });
    const draft = await onceExternal(ctx.db, {
      orgId: ctx.actor.orgId, roomId: ctx.roomId, kind: "gmail.draft", key: ctx.idempotencyKey, actor: ctx.actor.principal, onBehalfOf: access.actingUserId
    }, () => googleFor(ctx.env).api.createDraft(access.token, raw, input.threadId));
    return { data: { draftId: draft.draftId, to: input.to, subject: input.subject }, summary: `Dejé un borrador «${input.subject}» en Gmail.` };
  }
});

registerTool({
  id: "gmail.send",
  name: "Enviar un mail con Gmail",
  description: "Envía un mail (o un borrador existente) desde el Gmail de la persona en cuyo nombre actúa el agente. Siempre requiere aprobación.",
  category: "google",
  risk: "publish",
  defaultEnabled: false,
  defaultRequiresApproval: true,
  input: z.union([mailInput, z.object({ draftId: z.string().min(1).max(200) })]),
  async handler(input, ctx) {
    const access = await toolAccess(ctx, "draftId" in input ? ["gmail_compose"] : ["gmail_send"]);
    const api = googleFor(ctx.env).api;
    const sent = await onceExternal(ctx.db, {
      orgId: ctx.actor.orgId, roomId: ctx.roomId, kind: "gmail.send", key: ctx.idempotencyKey, actor: ctx.actor.principal, onBehalfOf: access.actingUserId
    }, () => ("draftId" in input
      ? api.sendDraft(access.token, input.draftId)
      : api.sendMessage(access.token, buildMime({ from: access.email, ...input }), input.threadId)));
    return { data: sent, summary: "draftId" in input ? "Envié el borrador." : `Envié «${input.subject}» a ${input.to.length} destinatario(s).` };
  }
});

// --- Calendar ---------------------------------------------------------------

const isoish = z.string().refine((value) => !Number.isNaN(Date.parse(value)), { message: "Fecha inválida" });

registerTool({
  id: "google_calendar.list_events",
  name: "Ver Google Calendar",
  description: "Lista los eventos del calendario de la persona en cuyo nombre actúa el agente en un rango de fechas.",
  category: "google",
  risk: "read",
  input: z.object({ from: isoish.optional(), to: isoish.optional(), query: z.string().max(200).optional(), limit: z.number().int().min(1).max(100).default(25) }),
  async handler(input, ctx) {
    const access = await toolAccess(ctx, ["calendar_read"]);
    const timeMin = new Date(input.from ?? Date.now()).toISOString();
    const timeMax = new Date(input.to ?? Date.parse(timeMin) + 7 * 86_400_000).toISOString();
    const events = await googleFor(ctx.env).api.listEvents(access.token, { timeMin, timeMax, query: input.query, max: input.limit });
    return { data: { events }, summary: `${events.length} evento(s) entre ${timeMin.slice(0, 10)} y ${timeMax.slice(0, 10)}.` };
  }
});

function localParts(date: Date, timeZone: string) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone, weekday: "short", hour: "numeric", minute: "numeric", hourCycle: "h23" })
    .formatToParts(date).map((p) => [p.type, p.value]));
  return { weekday: parts.weekday as string, minutes: Number(parts.hour) * 60 + Number(parts.minute) };
}

export function freeSlots(input: {
  busy: Array<{ start: string; end: string }>; from: Date; to: Date; durationMinutes: number; timeZone: string;
  workday: [number, number]; max: number;
}) {
  const step = 15 * 60_000;
  const busy = input.busy.map((b) => [Date.parse(b.start), Date.parse(b.end)] as const);
  const slots: Array<{ start: string; end: string }> = [];
  let runStart: number | null = null;
  const start = Math.ceil(input.from.getTime() / step) * step;
  const close = (end: number) => {
    if (runStart !== null && end - runStart >= input.durationMinutes * 60_000) slots.push({ start: new Date(runStart).toISOString(), end: new Date(end).toISOString() });
    runStart = null;
  };
  for (let t = start; t < input.to.getTime() && slots.length < input.max; t += step) {
    const local = localParts(new Date(t), input.timeZone);
    const working = !["Sat", "Sun"].includes(local.weekday) && local.minutes >= input.workday[0] && local.minutes + 15 <= input.workday[1];
    const free = working && !busy.some(([s, e]) => t < e && t + step > s);
    if (free && runStart === null) runStart = t;
    if (!free) close(t);
  }
  close(Math.min(input.to.getTime(), start + Math.ceil((input.to.getTime() - start) / step) * step));
  return slots.slice(0, input.max);
}

const hhmm = z.string().regex(/^\d{2}:\d{2}$/);
const toMinutes = (value: string) => Number(value.slice(0, 2)) * 60 + Number(value.slice(3));

registerTool({
  id: "google_calendar.find_free_slots",
  name: "Buscar huecos en la agenda",
  description: "Busca horarios libres en común para las personas de la sala (y otras direcciones) con la disponibilidad de Google Calendar.",
  category: "google",
  risk: "read",
  input: z.object({
    durationMinutes: z.number().int().min(15).max(480).default(30),
    from: isoish.optional(),
    to: isoish.optional(),
    memberIds: z.array(z.string().uuid()).max(50).optional(),
    extraEmails: z.array(z.string().email()).max(20).optional(),
    timeZone: z.string().max(60).default("Europe/Madrid"),
    workdayStart: hhmm.default("09:00"),
    workdayEnd: hhmm.default("18:00"),
    limit: z.number().int().min(1).max(20).default(5)
  }),
  async handler(input, ctx) {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: input.timeZone });
    } catch {
      throw badRequest("invalid_time_zone", "La zona horaria no es válida.");
    }
    const access = await toolAccess(ctx, ["calendar_read"]);
    const members = (await roomHumanEmails(ctx.db, ctx.roomId)).filter((m) => !input.memberIds || input.memberIds.includes(m.id));
    const emails = [...new Set([...members.map((m) => m.email), ...(input.extraEmails ?? []).map((e) => e.toLowerCase())])];
    const from = new Date(input.from ?? Date.now());
    const to = new Date(input.to ?? from.getTime() + 7 * 86_400_000);
    if (to.getTime() - from.getTime() > 31 * 86_400_000) throw badRequest("range_too_long", "Buscá huecos en un rango de hasta 31 días.");
    const calendars = await googleFor(ctx.env).api.freeBusy(access.token, emails, from.toISOString(), to.toISOString());
    const unknown = emails.filter((email) => calendars[email] === null || calendars[email] === undefined);
    const slots = freeSlots({
      busy: Object.values(calendars).flatMap((busy) => busy ?? []), from, to, durationMinutes: input.durationMinutes,
      timeZone: input.timeZone, workday: [toMinutes(input.workdayStart), toMinutes(input.workdayEnd)], max: input.limit
    });
    return {
      data: { slots, attendees: emails, unknownCalendars: unknown, timeZone: input.timeZone },
      summary: `${slots.length} hueco(s) de ${input.durationMinutes} min para ${emails.length} persona(s).`
    };
  }
});

registerTool({
  id: "google_calendar.create_event",
  name: "Crear un evento con Google Meet",
  description: "Crea un evento en Google Calendar con enlace de Google Meet y el enlace a la sala de Ágora, e invita a las personas de la sala. Requiere aprobación.",
  category: "google",
  risk: "publish",
  defaultEnabled: true,
  defaultRequiresApproval: true,
  input: z.object({
    title: z.string().trim().min(1).max(200),
    start: isoish,
    end: isoish.optional(),
    durationMinutes: z.number().int().min(5).max(600).default(30),
    timeZone: z.string().max(60).default("Europe/Madrid"),
    description: z.string().max(5000).optional(),
    memberIds: z.array(z.string().uuid()).max(100).optional(),
    extraEmails: z.array(z.string().email()).max(50).optional(),
    withMeet: z.boolean().default(true),
    sendInvites: z.boolean().default(true)
  }),
  async handler(input, ctx) {
    const meeting = await createRoomMeeting(ctx, input);
    return {
      data: meeting,
      summary: `Agendé «${input.title}»${meeting.meetUrl ? ` con Meet (${meeting.meetUrl})` : ""} para ${meeting.attendees.length} persona(s).`
    };
  }
});

// --- Meet y contactos -------------------------------------------------------

registerTool({
  id: "google_meet.list_recordings",
  name: "Ver grabaciones y transcripciones de Meet",
  description: "Busca la reunión de Google Meet por código y devuelve participantes, transcripción disponible y grabaciones.",
  category: "google",
  risk: "read",
  input: z.object({ meetingCode: z.string().regex(/^[a-z]{3}-?[a-z]{4}-?[a-z]{3}$/i) }),
  async handler(input, ctx) {
    await requireRoomAccess(ctx.db, ctx.actor, ctx.roomId);
    const access = await toolAccess(ctx, ["meet_read"]);
    const api = googleFor(ctx.env).api;
    const records = await api.conferenceRecords(access.token, input.meetingCode.toLowerCase());
    const out = [];
    for (const record of records.slice(0, 5)) {
      out.push({
        ...record,
        participants: (await api.participants(access.token, record.name)).map((p) => p.displayName),
        recordings: await api.recordings(access.token, record.name)
      });
    }
    return { data: { records: out }, summary: `${out.length} sesión(es) de Meet para ${input.meetingCode}.` };
  }
});

registerTool({
  id: "google_contacts.search",
  name: "Buscar personas en Google",
  description: "Busca personas en los contactos y el directorio de Google Workspace para invitarlas o escribirles.",
  category: "google",
  risk: "read",
  input: z.object({ query: z.string().trim().min(2).max(200), limit: z.number().int().min(1).max(25).default(10) }),
  async handler(input, ctx) {
    const access = await toolAccess(ctx, ["contacts_read"]);
    const people = await googleFor(ctx.env).api.searchPeople(access.token, input.query, input.limit);
    return { data: { people }, summary: `${people.length} persona(s) para «${input.query}».` };
  }
});