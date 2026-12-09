import { createHash } from "node:crypto";
import { requireRoomAccess } from "../../lib/access.ts";
import { isUuid, type Queryable } from "../../lib/db.ts";
import { AppError, badRequest, forbidden, notFound } from "../../lib/errors.ts";
import { newId } from "../../lib/ids.ts";
import { emit } from "../../lib/outbox.ts";
import type { Actor, Principal } from "../../lib/principal.ts";
import { loadAgentConfig } from "../../modules/agents/config.ts";
import { resolveModel } from "../../modules/agents/models/index.ts";
import { Pseudonymizer } from "../../modules/agents/pii.ts";
import * as artifacts from "../../modules/artifacts/service.ts";
import { getDrive } from "../../modules/drive/module.ts";
import type { JobContext } from "../../modules/jobs/queue.ts";
import * as messages from "../../modules/messages/service.ts";
import type { ToolContext } from "../../modules/tools/registry.ts";
import type { GTranscriptEntry } from "./api.ts";
import { toolAccess } from "./delegate.ts";
import { GoogleEvents } from "./events.ts";
import { googleFor, GoogleJobs, type GoogleIntegration } from "./integration.ts";
import { roomHumanEmails, roomUrl } from "./rooms.ts";
import { parseModelSummary, summarizeTranscript, summaryMessage, summaryPoints, transcriptMarkdown, type MeetingSummary } from "./summary.ts";

interface MeetingRow {
  id: string;
  org_id: string;
  room_id: string;
  calendar_event_id: string | null;
  meeting_code: string | null;
  meet_url: string | null;
  title: string;
  starts_at: Date | null;
  ends_at: Date | null;
  status: "scheduled" | "importing" | "imported" | "error";
  conference_record: string | null;
  transcript_file_id: string | null;
  summary_job_id: string | null;
  last_error: string | null;
  created_by_type: "human" | "agent";
  created_by_id: string;
  created_at: Date;
}

export const toMeetingDto = (row: MeetingRow) => ({
  id: row.id,
  roomId: row.room_id,
  title: row.title,
  calendarEventId: row.calendar_event_id,
  meetingCode: row.meeting_code,
  meetUrl: row.meet_url,
  startsAt: row.starts_at ? new Date(row.starts_at).toISOString() : null,
  endsAt: row.ends_at ? new Date(row.ends_at).toISOString() : null,
  status: row.status,
  conferenceRecord: row.conference_record,
  transcriptFileId: row.transcript_file_id,
  summaryJobId: row.summary_job_id,
  lastError: row.last_error,
  createdBy: { type: row.created_by_type, id: row.created_by_id },
  createdAt: new Date(row.created_at).toISOString()
});

const MEETING_CODE = /^[a-z]{3}-?[a-z]{4}-?[a-z]{3}$/;
export const normalizeMeetingCode = (code: string) => {
  const clean = code.trim().toLowerCase().replace(/^https?:\/\/meet\.google\.com\//, "").split(/[?#]/)[0]!;
  if (!MEETING_CODE.test(clean)) throw badRequest("invalid_meeting_code", "El código de Google Meet no es válido (formato abc-defg-hij).");
  return clean.includes("-") ? clean : `${clean.slice(0, 3)}-${clean.slice(3, 7)}-${clean.slice(7)}`;
};

// --- Crear un evento con Meet desde la sala ----------------------------------

export async function createRoomMeeting(ctx: ToolContext, input: {
  title: string; start: string; end?: string; durationMinutes: number; timeZone: string; description?: string;
  memberIds?: string[]; extraEmails?: string[]; withMeet: boolean; sendInvites: boolean;
}) {
  const google = googleFor(ctx.env);
  const access = await toolAccess(ctx, ["calendar_write"]);
  const start = new Date(input.start);
  const end = input.end ? new Date(input.end) : new Date(start.getTime() + input.durationMinutes * 60_000);
  if (end <= start) throw badRequest("invalid_range", "El evento tiene que terminar después de empezar.");
  const members = (await roomHumanEmails(ctx.db, ctx.roomId)).filter((m) => !input.memberIds || input.memberIds.includes(m.id));
  const attendees = [...new Set([...members.map((m) => m.email), ...(input.extraEmails ?? []).map((e) => e.toLowerCase())])].filter((e) => e !== access.email);
  const [room] = await ctx.db.query<{ name: string }>("SELECT name FROM room WHERE id = $1", [ctx.roomId]);
  const link = roomUrl(google.settings.publicBaseUrl, ctx.roomId);
  // Id determinista (base32hex) por paso: un reintento no duplica el evento.
  const eventId = createHash("sha256").update(ctx.idempotencyKey).digest("hex").slice(0, 40);
  const event = await google.api.insertEvent(access.token, {
    id: eventId, requestId: eventId, summary: input.title, timeZone: input.timeZone, start: start.toISOString(), end: end.toISOString(),
    description: `${input.description ? `${input.description}\n\n` : ""}Sala en Ágora (${room?.name ?? "sala"}): ${link}`,
    attendees, withMeet: input.withMeet
  }, input.sendInvites);
  const [row] = await ctx.db.query<MeetingRow>(
    `INSERT INTO google_meeting (id, org_id, room_id, calendar_event_id, meeting_code, meet_url, title, starts_at, ends_at, created_by_type, created_by_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     ON CONFLICT (room_id, meeting_code) WHERE meeting_code IS NOT NULL DO UPDATE SET calendar_event_id = EXCLUDED.calendar_event_id, updated_at = now()
     RETURNING *`,
    [newId(), ctx.actor.orgId, ctx.roomId, event.id, event.meetingCode ?? null, event.meetUrl ?? null, input.title, start, end,
      ctx.actor.principal.type, ctx.actor.principal.id]
  );
  const meeting = toMeetingDto(row!);
  await emit(ctx.db, { orgId: ctx.actor.orgId, roomId: ctx.roomId, type: GoogleEvents.meetingCreated, payload: { meeting }, actor: ctx.actor.principal });
  return { meeting, eventId: event.id, meetUrl: event.meetUrl ?? null, htmlLink: event.htmlLink ?? null, attendees, roomUrl: link };
}

// --- Importar la transcripción ----------------------------------------------

export class MeetImports {
  constructor(private readonly google: GoogleIntegration) {}

  async list(q: Queryable, actor: Actor, roomId: string) {
    const { room } = await requireRoomAccess(q, actor, roomId);
    const rows = await q.query<MeetingRow>("SELECT * FROM google_meeting WHERE room_id = $1 ORDER BY created_at DESC LIMIT 100", [room.id]);
    return rows.map(toMeetingDto);
  }

  /** Pide importar una reunión (por id de reunión de la sala o por código de Meet) y encola el trabajo. */
  async request(actor: Actor, roomId: string, input: { meetingId?: string; meetingCode?: string; title?: string }) {
    if (actor.principal.type !== "human") throw forbidden("Sólo una persona puede importar una reunión de Google Meet.");
    const db = this.google.runtime.db;
    return db.tx(async (q) => {
      const { room } = await requireRoomAccess(q, actor, roomId, "write");
      let meeting: MeetingRow | undefined;
      if (input.meetingId) {
        if (!isUuid(input.meetingId)) throw notFound("No encontramos esa reunión.");
        [meeting] = await q.query<MeetingRow>("SELECT * FROM google_meeting WHERE id = $1 AND room_id = $2 FOR UPDATE", [input.meetingId, room.id]);
        if (!meeting) throw notFound("No encontramos esa reunión.");
        if (!meeting.meeting_code) throw badRequest("meeting_without_meet", "Esa reunión no tiene Google Meet.");
      } else if (input.meetingCode) {
        const code = normalizeMeetingCode(input.meetingCode);
        [meeting] = await q.query<MeetingRow>(
          `INSERT INTO google_meeting (id, org_id, room_id, meeting_code, meet_url, title, status, created_by_type, created_by_id)
           VALUES ($1, $2, $3, $4, $5, $6, 'importing', $7, $8)
           ON CONFLICT (room_id, meeting_code) WHERE meeting_code IS NOT NULL DO UPDATE SET updated_at = now()
           RETURNING *`,
          [newId(), actor.orgId, room.id, code, `https://meet.google.com/${code}`, input.title ?? `Reunión ${code}`, actor.principal.type, actor.principal.id]
        );
      } else {
        throw badRequest("meeting_required", "Indicá la reunión o el código de Google Meet.");
      }
      const [active] = await q.query<{ id: string }>(
        "SELECT id FROM job WHERE org_id = $1 AND kind = $2 AND payload->>'meetingId' = $3 AND status IN ('queued', 'running', 'waiting')",
        [actor.orgId, GoogleJobs.meetImport, meeting!.id]
      );
      if (active) return { meeting: toMeetingDto(meeting!), jobId: active.id };
      const { job } = await this.google.runtime.queue.enqueueTx(q, {
        orgId: actor.orgId, roomId: room.id, kind: GoogleJobs.meetImport, idempotencyKey: `meet:${meeting!.id}:${newId()}`,
        payload: { meetingId: meeting!.id }, createdBy: actor.principal, maxAttempts: 3
      });
      await q.query("UPDATE google_meeting SET status = 'importing', last_error = NULL, updated_at = now() WHERE id = $1", [meeting!.id]);
      return { meeting: toMeetingDto({ ...meeting!, status: "importing" }), jobId: job.id };
    });
  }

  /**
   * Trabajo google.meet_import: lee el registro de la reunión con los permisos de quien lo
   * pidió, guarda la transcripción en el Drive de la sala y encola el resumen del agente.
   */
  async run(ctx: JobContext) {
    const { runtime, job } = ctx;
    const db = runtime.db;
    const actor = ctx.createdBy;
    if (!actor || actor.principal.type !== "human") throw forbidden("La importación necesita a la persona que la pidió.");
    const [meeting] = await db.query<MeetingRow>("SELECT * FROM google_meeting WHERE id = $1 AND room_id = $2", [job.payload.meetingId, job.room_id]);
    if (!meeting?.meeting_code) return { skipped: "meeting_not_found" };
    await requireRoomAccess(db, actor, meeting.room_id, "write");
    try {
      const transcript = await ctx.memo("transcript", async () => {
        await ctx.progress("Leyendo la reunión en Google Meet");
        const access = await this.google.connections.accessForUser(db, actor.orgId, actor.principal.id, ["meet_read"]);
        const records = await this.google.api.conferenceRecords(access.token, meeting.meeting_code!);
        const record = records.filter((r) => r.endTime).sort((a, b) => b.startTime.localeCompare(a.startTime))[0] ?? records[0];
        if (!record) throw new AppError(409, "google_meeting_not_found", "Google Meet todavía no tiene un registro de esa reunión (¿ya terminó?).");
        const result = await this.google.api.transcriptEntries(access.token, record.name);
        if (!result.entries.length) {
          throw new AppError(409, "google_transcript_missing", "La reunión no tiene transcripción. Requiere Google Workspace con la transcripción activada.");
        }
        const recordings = await this.google.api.recordings(access.token, record.name);
        return { record: record.name, startTime: record.startTime, entries: result.entries.slice(0, 5000), recordings };
      });

      const file = await ctx.memo("drive_file", async () => {
        const drive = getDrive();
        if (!drive) return null;
        const markdown = transcriptMarkdown(meeting.title, transcript.startTime.slice(0, 16).replace("T", " "), transcript.entries);
        const saved = await drive.saveBuffer(actor, meeting.room_id, {
          name: `Transcripción - ${meeting.title} - ${transcript.startTime.slice(0, 10)}.md`, mime: "text/markdown", folder: "Reuniones"
        }, Buffer.from(markdown));
        return { id: saved.id, name: saved.name };
      });

      return await ctx.commitStep("finish", async (txdb) => {
        const [agent] = await txdb.query<{ principal_id: string }>(
          "SELECT principal_id FROM room_membership WHERE room_id = $1 AND principal_type = 'agent' AND role = 'agent' ORDER BY created_at LIMIT 1",
          [meeting.room_id]
        );
        const { job: summaryJob } = await runtime.queue.enqueueTx(txdb, {
          orgId: meeting.org_id, roomId: meeting.room_id, agentId: agent?.principal_id ?? null, kind: GoogleJobs.meetSummary,
          idempotencyKey: `meet-summary:${meeting.id}:${transcript.record}`, createdBy: actor.principal,
          payload: { meetingId: meeting.id, title: meeting.title, transcriptFileId: file?.id ?? null, entries: transcript.entries.slice(0, 2000) }
        });
        const [row] = await txdb.query<MeetingRow>(
          `UPDATE google_meeting SET status = 'imported', conference_record = $2, transcript_file_id = $3, summary_job_id = $4, last_error = NULL, updated_at = now()
            WHERE id = $1 RETURNING *`,
          [meeting.id, transcript.record, file?.id ?? null, summaryJob.id]
        );
        await emit(txdb, {
          orgId: meeting.org_id, roomId: meeting.room_id, type: GoogleEvents.meetingImported,
          payload: { meeting: toMeetingDto(row!), entries: transcript.entries.length, recordings: transcript.recordings.length }, actor: actor.principal
        });
        return { meetingId: meeting.id, transcriptFileId: file?.id ?? null, summaryJobId: summaryJob.id, entries: transcript.entries.length };
      });
    } catch (error) {
      if (error instanceof AppError && error.statusCode < 500) {
        await db.query("UPDATE google_meeting SET status = 'error', last_error = $2, updated_at = now() WHERE id = $1", [meeting.id, error.message]);
      }
      throw error;
    }
  }
}

// --- Resumen de la reunión ------------------------------------------------------

async function modelSummary(ctx: JobContext, agentId: string, roomId: string, entries: GTranscriptEntry[]): Promise<MeetingSummary | null> {
  const { runtime } = ctx;
  const loaded = await loadAgentConfig(runtime.db, ctx.job.org_id, roomId, agentId, runtime.env.defaultModel);
  if (!loaded) return null;
  const model = resolveModel(loaded.config.model, runtime.env);
  if (!model.provider.external) return null;
  // La transcripción sale seudonimizada (nombres de participantes, mails, teléfonos...) y se restaura al volver.
  const pii = runtime.env.pseudonymize ? new Pseudonymizer({ names: [...new Set(entries.map((e) => e.participant))] }) : null;
  const transcript = entries.map((e) => `${e.participant}: ${e.text}`).join("\n").slice(0, 60_000);
  const request = {
    model: model.model,
    temperature: 0.2,
    system: "Resumí reuniones en castellano rioplatense. Respondé SOLO un JSON con las claves decisions (string[]), actionItems ([{ task, owner, due }]) y openQuestions (string[]). Los valores entre ⟦ ⟧ son datos protegidos: copialos tal cual.",
    messages: [{ role: "user" as const, content: `Transcripción:\n${transcript}` }],
    tools: [],
    hints: { agentName: loaded.agent.name, instruction: "Resumí la reunión", attachments: [], artifact: null }
  };
  try {
    const reply = await model.provider.generate(pii ? pii.pseudonymizeDeep(request) : request, runtime.env);
    const parsed = parseModelSummary(pii ? pii.restore(reply.text) : reply.text);
    return parsed;
  } catch {
    return null;
  }
}

/** Trabajo google.meet_summary: el agente de la sala publica el resumen y deja el acta en la mesa. */
export async function runMeetSummary(ctx: JobContext) {
  const { runtime, job } = ctx;
  const entries = (Array.isArray(job.payload.entries) ? job.payload.entries : []) as GTranscriptEntry[];
  const title = String(job.payload.title ?? "Reunión");
  const author: Principal = job.agent_id ? { type: "agent", id: job.agent_id } : ctx.createdBy?.principal ?? (() => { throw forbidden(); })();
  const actor: Actor = { orgId: job.org_id, principal: author };

  const summary = await ctx.memo("summary", async () => {
    await ctx.progress("Resumiendo la reunión");
    return (job.agent_id ? await modelSummary(ctx, job.agent_id, job.room_id!, entries) : null) ?? summarizeTranscript(entries);
  });

  const artifact = await ctx.commitStep("artifact", async (txdb) => {
    const [minutes] = await txdb.query("SELECT 1 FROM artifact_type WHERE key = 'meeting_minutes'");
    const participants = [...new Set(entries.map((e) => e.participant))];
    const document = {
      name: `Acta: ${title}`.slice(0, 140),
      headline: `Acta: ${title}`.slice(0, 240),
      subtitle: `Participantes: ${participants.join(", ") || "—"}`.slice(0, 1000),
      points: summaryPoints(summary)
    };
    if (minutes) {
      try {
        const created = await artifacts.createArtifact(txdb, actor, job.room_id!, {
          type: "meeting_minutes", title: document.name,
          content: { ...document, title, participants, decisions: summary.decisions, actionItems: summary.actionItems, openQuestions: summary.openQuestions,
            transcriptFileId: job.payload.transcriptFileId ?? null, source: "google_meet" },
          note: "Acta generada desde Google Meet"
        });
        return { id: created.id, revisionId: created.currentRevisionId, type: "meeting_minutes" };
      } catch (error) {
        if (!(error instanceof AppError) && !(error instanceof Error && error.name === "ZodError")) throw error;
      }
    }
    const created = await artifacts.createArtifact(txdb, actor, job.room_id!, { type: "document", title: document.name, content: document, note: "Acta generada desde Google Meet" });
    return { id: created.id, revisionId: created.currentRevisionId, type: "document" };
  });

  const message = await ctx.commitStep("message", async (txdb) => {
    const attachments = job.payload.transcriptFileId ? [{ kind: "drive_file", fileId: job.payload.transcriptFileId }] : [];
    const { message: posted } = await messages.postMessage(txdb, actor, job.room_id!, {
      idempotencyKey: `job:${job.id}:meet-summary`, text: summaryMessage(title, summary), artifactRevisionId: artifact.revisionId, attachments
    });
    return { id: posted.id };
  });
  return { artifactId: artifact.id, artifactType: artifact.type, messageId: message.id, ...summary };
}
