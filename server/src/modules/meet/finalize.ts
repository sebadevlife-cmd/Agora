import type { Db, Queryable } from "../../lib/db.ts";
import { AppError } from "../../lib/errors.ts";
import { emit } from "../../lib/outbox.ts";
import type { Actor } from "../../lib/principal.ts";
import * as artifacts from "../artifacts/service.ts";
import { getDrive } from "../drive/routes.ts";
import { registerJobHandler, type JobContext } from "../jobs/queue.ts";
import type { Runtime } from "../jobs/runtime.ts";
import * as messages from "../messages/service.ts";
import { MeetEvents } from "./events.ts";
import { scribeFor } from "./scribe.ts";
import { summarizeMeeting, summaryMessage, type MeetingSummary } from "./summary.ts";
import { buildMeetingReconfig } from "../workflows/star-flows.ts";
import { assembleTranscript, loadSegments, saveSessionResult, toSessionDto, type SessionRow } from "./transcript.ts";

export const MEET_FINALIZE_JOB = "meet.finalize";

export function enqueueFinalize(runtime: Runtime, q: Queryable, session: Pick<SessionRow, "id" | "org_id" | "room_id">) {
  return runtime.queue.enqueueTx(q, {
    orgId: session.org_id,
    roomId: session.room_id,
    kind: MEET_FINALIZE_JOB,
    idempotencyKey: `finalize:${session.id}`,
    payload: { sessionId: session.id }
  });
}

const points = (summary: MeetingSummary) => [
  ...summary.decisions.map((d) => `Decisión: ${d}`),
  ...summary.actionItems.map((a) => `Tarea: ${a.task} — ${a.owner ?? "sin responsable"}${a.due ? ` — ${a.due}` : ""}`),
  ...summary.openQuestions.map((q) => `Pregunta abierta: ${q}`)
].slice(0, 200).map((point) => point.slice(0, 1000));

/**
 * Después de la reunión: arma la transcripción (txt, vtt y json) en el Drive de la sala,
 * la resume y publica la minuta en el chat (y en la mesa como acta o documento).
 * Cada paso queda confirmado, así que un reintento no duplica archivos ni mensajes.
 */
export async function runFinalize(ctx: JobContext) {
  const { runtime, job } = ctx;
  const db: Db = runtime.db;
  const sessionId = String(job.payload.sessionId ?? "");
  const [session] = await db.query<SessionRow>("SELECT * FROM meet_session WHERE id = $1", [sessionId]);
  if (!session) return { skipped: "session_not_found" };
  if (session.finalized_at) return { skipped: "already_finalized" };

  const segments = await ctx.memo("segments", () => loadSegments(db, session.id));
  if (!segments.length) {
    await saveSessionResult(db, session.id, null, []);
    return { skipped: "empty_transcript" };
  }
  const startedAt = new Date(session.started_at).toISOString();
  const transcript = assembleTranscript(session.id, startedAt, segments);
  const scribeId = await ctx.memo("scribe", () => scribeFor(db, session.org_id, session.room_id));
  const actor: Actor = { orgId: session.org_id, principal: { type: "agent", id: scribeId } };
  const stamp = startedAt.slice(0, 16).replace("T", " ").replace(":", "h");

  const files = await ctx.memo("drive_files", async () => {
    const drive = getDrive();
    if (!drive) return [];
    await ctx.progress("Guardando la transcripción en el Drive");
    const save = async (ext: string, mime: string, body: string) => {
      const saved = await drive.saveBuffer(actor, session.room_id, { name: `Reunión ${stamp}.${ext}`, mime, folder: "Reuniones" }, Buffer.from(body, "utf8"));
      return { id: saved.id, name: saved.name, mime };
    };
    return [
      await save("txt", "text/plain", transcript.txt),
      await save("vtt", "text/vtt", transcript.vtt),
      await save("json", "application/json", JSON.stringify(transcript.json, null, 2))
    ];
  });

  const summary = await ctx.memo("summary", async () => {
    await ctx.progress("Resumiendo la reunión");
    return summarizeMeeting(runtime.env, transcript);
  });

  const artifact = await ctx.commitStep("artifact", async (txdb) => {
    const [minutes] = await txdb.query("SELECT 1 FROM artifact_type WHERE key = 'meeting_minutes'");
    const title = `Minuta ${stamp}`;
    const document = {
      name: title,
      headline: title,
      subtitle: `${summary.summary}\nParticipantes: ${transcript.json.speakers.join(", ") || "—"}`.slice(0, 1000),
      points: points(summary)
    };
    if (minutes) {
      try {
        const created = await artifacts.createArtifact(txdb, actor, session.room_id, {
          type: "meeting_minutes", title,
          content: { ...document, title, participants: transcript.json.speakers, summary: summary.summary, decisions: summary.decisions,
            actionItems: summary.actionItems, openQuestions: summary.openQuestions, transcriptFileId: files[0]?.id ?? null, source: "livekit" },
          note: "Minuta del Escriba"
        });
        return { id: created.id, revisionId: created.currentRevisionId, type: "meeting_minutes" };
      } catch (error) {
        if (!(error instanceof AppError) && !(error instanceof Error && error.name === "ZodError")) throw error;
      }
    }
    const created = await artifacts.createArtifact(txdb, actor, session.room_id, { type: "document", title, content: document, note: "Minuta del Escriba" });
    return { id: created.id, revisionId: created.currentRevisionId, type: "document" };
  });

  let reconfigBlock = "";
  let reconfigArtifact: { id: string; revisionId: string } | null = null;
  try {
    const reconfig = await buildMeetingReconfig({
      db,
      actor,
      roomId: session.room_id,
      title: `Reunión ${stamp}`,
      notes: transcript.txt,
      summary: summary.summary,
      decisions: summary.decisions,
      actionItems: summary.actionItems.map(({ task, owner, due }) => ({ task, owner: owner ?? undefined, due: due ?? undefined }))
    });
    reconfigBlock = reconfig.a2uiBlock;
    if (reconfig.revisionId) reconfigArtifact = { id: reconfig.artifactId, revisionId: reconfig.revisionId };
  } catch {
    // Si falla el patch automático, se mantiene el acta estándar.
  }

  const message = await ctx.commitStep("message", async (txdb) => {
    const { message: posted } = await messages.postMessage(txdb, actor, session.room_id, {
      idempotencyKey: `meet:${session.id}:summary`,
      text: `${summaryMessage(summary)}${reconfigBlock}`.slice(0, 12_000),
      artifactRevisionId: reconfigArtifact?.revisionId ?? artifact.revisionId,
      attachments: files.map((file) => ({ kind: "drive_file", fileId: file.id }))
    });
    return { id: posted.id };
  });

  await ctx.commitStep("finish", async (txdb) => {
    const result = { ...summary, artifactId: artifact.id, artifactType: artifact.type, messageId: message.id };
    await saveSessionResult(txdb, session.id, result, files);
    const [row] = await txdb.query<SessionRow>("SELECT * FROM meet_session WHERE id = $1", [session.id]);
    await emit(txdb, { orgId: session.org_id, roomId: session.room_id, type: MeetEvents.summaryReady, payload: { session: toSessionDto(row!) }, actor: actor.principal });
    return true;
  });
  return { sessionId: session.id, files: files.map((f) => f.id), artifactId: artifact.id, messageId: message.id, source: summary.source };
}

registerJobHandler(MEET_FINALIZE_JOB, { run: runFinalize });
