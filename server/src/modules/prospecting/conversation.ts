import { createHash } from "node:crypto";
import { z } from "zod";
import { badRequest, conflict, forbidden } from "../../lib/errors.ts";
import { toolAccess, delegateFor } from "../../integrations/google/delegate.ts";
import { googleFor } from "../../integrations/google/integration.ts";
import { buildMime, freeSlots } from "../../integrations/google/tools.ts";
import { registerTool, type ToolContext } from "../tools/registry.ts";
import { line } from "./engine.ts";
import { change, current, reserve, finish, result } from "./guard.ts";
import { contact, log, outcome, lockOrg } from "./service.ts";
import { footer } from "./providers.ts";

const google = { category: "gtm", risk: "external" as const, defaultEnabled: true, defaultRequiresApproval: true };
const open = ["interested", "reply"];
const hash = (key: string) => createHash("sha256").update(key).digest("hex").slice(0, 40);
// A room editor may not lend themselves another member's OAuth grant.
async function approved(ctx: ToolContext, features: Parameters<typeof toolAccess>[1]) {
  const user = await delegateFor(ctx);
  const [granted] = await ctx.db.query(
    `SELECT 1 FROM tool_approval WHERE room_id=$1 AND job_id=$2 AND step_key=$3
 AND decided_by_type='human' AND decided_by_id=$4 AND status='approved'`,
    [ctx.roomId, ctx.job?.id, ctx.job?.stepKey, user],
  );
  if (!granted) throw forbidden("La persona titular de la cuenta Google debe aprobar el paso.");
  const access = await toolAccess({ ...ctx, config: { ...ctx.config, actAsUserId: user } }, features);
  if (access.actingUserId !== user) throw forbidden();
  return access;
}
const address = (s: string) => (s.match(/^[^<>]*<([^<>]+)>$/)?.[1] ?? s).trim().toLowerCase();
const subject = (s: string) =>
  s
    .replace(/^(?:(?:re|res|rv|aw)\s*:\s*)+/i, "")
    .trim()
    .toLowerCase();
const replyText = (s: string) =>
  s
    .split(/(?:^|\n)(?:\s*>|On .+ wrote:|El .+ escribió:|[- ]+Original Message|De: )/im)[0]!
    .split(footer)[0]!
    .trim()
    .slice(0, 3500);

registerTool({
  ...google,
  id: "gtm.sync_replies",
  name: "Sincronizar respuestas del contacto",
  description:
    "Busca en Gmail solo respuestas a envíos registrados del contacto. Detiene el seguimiento y aplica bajas.",
  input: change.strict(),
  async handler(i, ctx) {
    const stages = ["sent", "draft", "queued", "failed", "reply", "interested", "booked", "lost"];
    const { p } = await current(ctx.db, ctx, i, stages, false);
    const access = await approved(ctx, ["gmail_read"]);
    const records = await ctx.db.query<{ sent: Date; step: number; sender: string }>(
      `SELECT e.created_at AS sent,(e.detail->>'step')::int AS step,
 (SELECT a.detail->>'sender' FROM gtm_event a WHERE a.contact_id=e.contact_id AND a.kind='approved'
 AND a.created_at<=e.created_at ORDER BY a.created_at DESC LIMIT 1) AS sender
 FROM gtm_event e WHERE e.contact_id=$1 AND e.kind='sent' ORDER BY e.created_at`,
      [p.id],
    );
    const own = records.filter((r) => r.sender?.toLowerCase() === access.email.toLowerCase());
    if (!own.length) throw conflict("gtm_mailbox", "No hay envíos de esta campaña desde la cuenta vinculada.");
    const api = googleFor(ctx.env).api;
    const hits = await api.searchThreads(
      access.token,
      "from:" + p.email + " after:" + Math.floor(new Date(own[0]!.sent).getTime() / 1000),
      10,
    );
    const messages: { at: number; text: string; threadId: string; subject: string; receipt: string }[] = [];
    for (const h of hits) {
      if (!own.some((r) => subject(p.sequence[r.step]!.subject) === subject(h.subject))) continue;
      const thread = await api.getThread(access.token, h.id);
      for (const m of thread?.messages ?? []) {
        const at = Date.parse(m.date);
        if (
          address(m.from) !== p.email ||
          !m.to.some((s) => address(s) === access.email.toLowerCase()) ||
          !own.some(
            (r) => at >= new Date(r.sent).getTime() && subject(p.sequence[r.step]!.subject) === subject(m.subject),
          )
        )
          continue;
        const text = replyText(m.body || m.snippet);
        if (text)
          messages.push({
            at,
            text,
            threadId: h.id,
            subject: m.subject,
            receipt: "gmail:" + hash(access.actingUserId + ":" + m.id),
          });
      }
    }
    return ctx.db.tx(async (q) => {
      const { c, p } = await current(q, ctx, i, stages);
      let count = 0,
        stage = p.stage;
      for (const m of messages.sort((a, b) => a.at - b.at)) {
        if (
          (await q.query("SELECT 1 FROM gtm_event WHERE campaign_id=$1 AND detail->>'receipt'=$2", [c.id, m.receipt]))
            .length
        )
          continue;
        const status = await outcome(q, c, p, ctx.actor.principal.id, "message", m.text, m.receipt);
        await q.query(
          `UPDATE gtm_event SET detail=detail || $3::jsonb WHERE campaign_id=$1 AND detail->>'receipt'=$2`,
          [
            c.id,
            m.receipt,
            JSON.stringify({
              source: "Gmail",
              mailbox: access.actingUserId,
              threadId: m.threadId,
              subject: m.subject,
              received: m.at,
            }),
          ],
        );
        stage = p.stage === "booked" && status !== "blocked" ? "booked" : status;
        count++;
        if (stage === "blocked") break;
      }
      return result({ count, stage, version: p.version + count }, "Respuestas nuevas registradas en la ficha.");
    });
  },
});

registerTool({
  ...google,
  id: "gtm.reply_draft",
  name: "Crear respuesta en Gmail",
  description:
    "Deja un borrador en el hilo sincronizado del contacto para envío manual. Solo la persona titular puede aprobar.",
  input: change.extend({ body: z.string().trim().min(1).max(3000) }).strict(),
  async handler(i, ctx) {
    const access = await approved(ctx, ["gmail_compose"]);
    const key = "reply:" + i.contactId + ":" + i.version;
    const { p, thread } = await ctx.db.tx(async (q) => {
      const { c, p } = await current(q, ctx, i, open);
      const [thread] = await q.query<{ subject: string; thread_id: string }>(
        `SELECT detail->>'subject' AS subject,detail->>'threadId' AS thread_id FROM gtm_event
 WHERE contact_id=$1 AND detail->>'mailbox'=$2 AND kind IN ('reply','interested') ORDER BY (detail->>'received')::bigint DESC LIMIT 1`,
        [p.id, access.actingUserId],
      );
      if (!thread?.thread_id) throw conflict("gtm_thread", "Sincronizá primero el hilo en la cuenta de origen.");
      await reserve(q, c, p, "reply_draft", key);
      return { p, thread };
    });
    const raw = buildMime({
      from: access.email,
      to: [p.email],
      subject: thread.subject,
      body: i.body + "\n\n" + footer,
    });
    try {
      const draft = await googleFor(ctx.env).api.createDraft(access.token, raw, thread.thread_id);
      if (!draft.draftId) throw Error();
      await ctx.db.tx(async (q) => {
        await finish(q, i.campaignId, key, { draftId: draft.draftId });
        await log(q, i.campaignId, "reply_draft", ctx.actor.principal.id, p.id, { draftId: draft.draftId });
      });
      return result({ draftId: draft.draftId }, "Borrador en Gmail pendiente de envío humano.");
    } catch {
      await finish(ctx.db, i.campaignId, key, null);
      throw conflict("gtm_uncertain", "Comprobá los borradores de Gmail antes de continuar.");
    }
  },
});

const schedule = change.extend({
  timeZone: z
    .string()
    .max(80)
    .refine((t) => {
      try {
        new Intl.DateTimeFormat("es", { timeZone: t });
        return true;
      } catch {
        return false;
      }
    })
    .default("Europe/Madrid"),
  duration: z.union([z.literal(15), z.literal(30), z.literal(45), z.literal(60)]).default(30),
});
const plus = (date: Date, min: number) => new Date(date.getTime() + min * 60000);
function future(start: Date) {
  if (start.getTime() < Date.now() || start.getTime() > Date.now() + 60 * 86400000)
    throw badRequest("gtm_window", "Elegí una fecha futura dentro de 60 días.");
}
async function availability(
  ctx: ToolContext,
  access: Awaited<ReturnType<typeof approved>>,
  from: Date,
  to: Date,
  durationMinutes: number,
  timeZone: string,
) {
  const map = await googleFor(ctx.env).api.freeBusy(access.token, [access.email], from.toISOString(), to.toISOString());
  const busy = map[access.email.toLowerCase()];
  if (!busy) throw conflict("gtm_calendar", "Calendar no confirmó la disponibilidad.");
  return freeSlots({ busy, from, to, durationMinutes, timeZone, workday: [540, 1080], max: 5 })
    .filter((s) => Date.parse(s.end) - Date.parse(s.start) >= durationMinutes * 60000)
    .map((s) => ({ start: s.start, end: plus(new Date(s.start), durationMinutes).toISOString() }));
}
registerTool({
  ...google,
  id: "gtm.slots",
  name: "Proponer horarios",
  description:
    "Consulta siete días de disponibilidad del titular en Calendar, de lunes a viernes de 9 a 18 en la zona solicitada.",
  input: schedule.extend({ from: z.iso.datetime() }).strict(),
  async handler(i, ctx) {
    await current(ctx.db, ctx, i, open, false);
    const from = new Date(i.from);
    future(from);
    const access = await approved(ctx, ["calendar_read"]);
    const slots = await availability(ctx, access, from, plus(from, 7 * 1440), i.duration, i.timeZone);
    return result({ timeZone: i.timeZone, slots }, "Horarios en UTC para presentar en la zona solicitada.");
  },
});
registerTool({
  ...google,
  id: "gtm.book",
  name: "Invitar al contacto a una reunión",
  description:
    "Tras acuerdo del contacto, pide aprobación al titular, vuelve a validar el horario e invita solo al contacto por Calendar.",
  input: schedule
    .extend({ start: z.iso.datetime(), title: line(140), company: line(150), acceptance: line(400).min(5) })
    .strict(),
  async handler(i, ctx) {
    const start = new Date(i.start),
      end = plus(start, i.duration);
    future(start);
    const access = await approved(ctx, ["calendar_read", "calendar_write"]);
    const key = "book:" + i.contactId;
    const id = hash(key + ":" + access.actingUserId);
    const { p, c } = await ctx.db.tx(async (q) => {
      const { p, c } = await current(q, ctx, i, open);
      const [last] = await q.query<{ text: string }>(
        `SELECT detail->>'text' AS text FROM gtm_event WHERE contact_id=$1 AND kind IN ('reply','interested')
 ORDER BY created_at DESC,(detail->>'received')::bigint DESC NULLS LAST LIMIT 1`,
        [p.id],
      );
      if (p.profile.company !== i.company || !last?.text?.includes(i.acceptance))
        throw conflict(
          "gtm_confirmation",
          "La empresa y la cita textual deben coincidir con la última respuesta. El titular valida el horario.",
        );
      const overlap = await q.query(
        `SELECT 1 FROM gtm_action WHERE organizer=$1 AND kind='book' AND starts_at<$3 AND ends_at>$2`,
        [access.actingUserId, start, end],
      );
      if (overlap.length) throw conflict("gtm_busy", "Ese horario ya está reservado en Prospección.");
      await reserve(q, c, p, "book", key);
      await q.query(
        "UPDATE gtm_action SET organizer=$3,starts_at=$4,ends_at=$5 WHERE campaign_id=$1 AND action_key=$2",
        [c.id, key, access.actingUserId, start, end],
      );
      return { p, c };
    });
    try {
      const free = await availability(ctx, access, start, end, i.duration, i.timeZone);
      if (!free.some((s) => s.start === start.toISOString() && s.end === end.toISOString()))
        throw conflict("gtm_busy", "El horario ya no está disponible.");
      await current(ctx.db, ctx, i, open, false);
    } catch (e) {
      await ctx.db.query("DELETE FROM gtm_action WHERE campaign_id=$1 AND action_key=$2", [c.id, key]);
      throw e;
    }
    try {
      const event = await googleFor(ctx.env).api.insertEvent(
        access.token,
        {
          id,
          requestId: id,
          start: start.toISOString(),
          end: end.toISOString(),
          summary: i.title,
          description: "",
          timeZone: i.timeZone,
          attendees: [p.email],
          withMeet: true,
        },
        true,
      );
      if (
        event.id !== id ||
        Date.parse(event.start) !== start.getTime() ||
        Date.parse(event.end) !== end.getTime() ||
        !event.attendees.some((a) => a.email.toLowerCase() === p.email)
      )
        throw Error();
      const data = { eventId: event.id, start: event.start, end: event.end };
      const stage = await ctx.db.tx(async (q) => {
        await lockOrg(q, c.org_id);
        const live = await contact(q, c.id, p.id, true);
        await finish(q, c.id, key, data);
        await log(q, c.id, "calendar", ctx.actor.principal.id, p.id, data);
        if (live.version !== i.version) return live.stage;
        return outcome(q, c, live, ctx.actor.principal.id, "booked", "", "calendar:" + id);
      });
      return result(
        { ...data, stage },
        stage === "booked"
          ? "Calendar confirmó la reserva."
          : "Calendar creó la invitación. La ficha cambió durante el proceso, revisala.",
      );
    } catch {
      await finish(ctx.db, c.id, key, null);
      throw conflict("gtm_uncertain", "No se pudo confirmar la invitación. Revisá Calendar antes de continuar.");
    }
  },
});
