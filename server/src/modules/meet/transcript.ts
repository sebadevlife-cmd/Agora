import { json, type Queryable } from "../../lib/db.ts";
import { newId } from "../../lib/ids.ts";
import { emit } from "../../lib/outbox.ts";
import type { Principal } from "../../lib/principal.ts";
import { MeetEvents } from "./events.ts";

export interface SessionRow {
  id: string;
  org_id: string;
  room_id: string;
  livekit_room: string;
  livekit_sid: string | null;
  status: "active" | "finished";
  transcribing: boolean;
  recording: boolean;
  egress_id: string | null;
  started_at: Date;
  finished_at: Date | null;
  finalized_at: Date | null;
  summary: unknown;
  files: unknown[];
}

export const toSessionDto = (row: SessionRow) => ({
  id: row.id,
  status: row.status,
  transcribing: row.transcribing,
  recording: row.recording,
  startedAt: new Date(row.started_at).toISOString(),
  finishedAt: row.finished_at ? new Date(row.finished_at).toISOString() : null,
  finalizedAt: row.finalized_at ? new Date(row.finalized_at).toISOString() : null,
  summary: row.summary ?? null,
  files: row.files ?? []
});

export async function activeSession(q: Queryable, roomId: string): Promise<SessionRow | undefined> {
  const [row] = await q.query<SessionRow>("SELECT * FROM meet_session WHERE room_id = $1 AND status = 'active'", [roomId]);
  return row;
}

/** Abre (o devuelve) la sesión activa de la sala. created = true sólo la primera vez. */
export async function openSession(q: Queryable, input: { orgId: string; roomId: string; livekitRoom: string; sid?: string | null }) {
  if (input.sid) {
    const [same] = await q.query<SessionRow>("SELECT * FROM meet_session WHERE livekit_sid = $1", [input.sid]);
    if (same) return { session: same, created: false };
  }
  const current = await activeSession(q, input.roomId);
  if (current) {
    if (input.sid && !current.livekit_sid) {
      const [row] = await q.query<SessionRow>("UPDATE meet_session SET livekit_sid = $2 WHERE id = $1 RETURNING *", [current.id, input.sid]);
      return { session: row!, created: false };
    }
    return { session: current, created: false };
  }
  const [row] = await q.query<SessionRow>(
    `INSERT INTO meet_session (id, org_id, room_id, livekit_room, livekit_sid) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT DO NOTHING RETURNING *`,
    [newId(), input.orgId, input.roomId, input.livekitRoom, input.sid ?? null]
  );
  if (row) return { session: row, created: true };
  return { session: (await activeSession(q, input.roomId))!, created: false };
}

export interface SegmentInput {
  /** Clave del cliente para deduplicar reintentos. */
  key?: string;
  speakerIdentity: string;
  speakerName?: string;
  text: string;
  startMs?: number;
  endMs?: number;
}

export interface SegmentRow {
  id: string;
  session_id: string;
  room_id: string;
  seq: string;
  speaker_identity: string;
  speaker_name: string;
  principal_type: "human" | "agent" | null;
  principal_id: string | null;
  text: string;
  start_ms: number;
  end_ms: number;
  created_at: Date;
}

export const toSegmentDto = (row: SegmentRow) => ({
  id: row.id,
  sessionId: row.session_id,
  speaker: { identity: row.speaker_identity, name: row.speaker_name, principal: row.principal_type && row.principal_id ? { type: row.principal_type, id: row.principal_id } : null },
  text: row.text,
  startMs: row.start_ms,
  endMs: row.end_ms,
  createdAt: new Date(row.created_at).toISOString()
});
export type SegmentDto = ReturnType<typeof toSegmentDto>;

export function parseIdentity(identity: string): Principal | null {
  const [type, id] = identity.split(":");
  return (type === "human" || type === "agent") && id && /^[0-9a-f-]{36}$/i.test(id) ? { type, id } : null;
}

/** Guarda segmentos finales y los emite en vivo (un evento por lote). */
export async function addSegments(q: Queryable, session: SessionRow, segments: SegmentInput[], names: Map<string, string>, actor: Principal) {
  const stored: SegmentRow[] = [];
  for (const segment of segments) {
    const text = segment.text.trim().slice(0, 8000);
    if (!text) continue;
    const principal = parseIdentity(segment.speakerIdentity);
    const [row] = await q.query<SegmentRow>(
      `INSERT INTO meet_transcript_segment (id, session_id, room_id, speaker_identity, speaker_name, principal_type, principal_id, text, start_ms, end_ms, client_key)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       ON CONFLICT DO NOTHING RETURNING *`,
      [newId(), session.id, session.room_id, segment.speakerIdentity, segment.speakerName || names.get(segment.speakerIdentity) || "Participante",
        principal?.type ?? null, principal?.id ?? null, text, Math.max(0, Math.round(segment.startMs ?? 0)), Math.max(0, Math.round(segment.endMs ?? segment.startMs ?? 0)),
        segment.key ?? null]
    );
    if (row) stored.push(row);
  }
  if (stored.length) {
    await emit(q, {
      orgId: session.org_id, roomId: session.room_id, type: MeetEvents.transcriptSegment,
      payload: { sessionId: session.id, segments: stored.map(toSegmentDto) }, actor
    });
  }
  return stored.map(toSegmentDto);
}

export async function loadSegments(q: Queryable, sessionId: string, limit = 5000): Promise<SegmentDto[]> {
  const rows = await q.query<SegmentRow>(
    "SELECT * FROM meet_transcript_segment WHERE session_id = $1 ORDER BY start_ms, seq LIMIT $2",
    [sessionId, limit]
  );
  return rows.map(toSegmentDto);
}

const pad = (n: number, size = 2) => String(n).padStart(size, "0");

export function vttTime(ms: number): string {
  const total = Math.max(0, Math.round(ms));
  const h = Math.floor(total / 3_600_000);
  const m = Math.floor((total % 3_600_000) / 60_000);
  const s = Math.floor((total % 60_000) / 1000);
  return `${pad(h)}:${pad(m)}:${pad(s)}.${pad(total % 1000, 3)}`;
}

const clock = (ms: number) => vttTime(ms).slice(0, 8);

export interface AssembledTranscript {
  txt: string;
  vtt: string;
  json: { sessionId: string; startedAt: string; speakers: string[]; segments: Array<{ speaker: string; identity: string; startMs: number; endMs: number; text: string }> };
}

/**
 * Une los segmentos en orden temporal: consecutivos del mismo hablante (con menos de
 * 2 s de silencio) se juntan en un solo turno para que la transcripción se lea bien.
 */
export function assembleTranscript(sessionId: string, startedAt: string, segments: SegmentDto[]): AssembledTranscript {
  const ordered = [...segments].sort((a, b) => a.startMs - b.startMs);
  const turns: Array<{ speaker: string; identity: string; startMs: number; endMs: number; text: string }> = [];
  for (const segment of ordered) {
    const last = turns.at(-1);
    if (last && last.identity === segment.speaker.identity && segment.startMs - last.endMs < 2000) {
      last.text = `${last.text} ${segment.text}`;
      last.endMs = Math.max(last.endMs, segment.endMs);
    } else {
      turns.push({ speaker: segment.speaker.name, identity: segment.speaker.identity, startMs: segment.startMs, endMs: Math.max(segment.endMs, segment.startMs), text: segment.text });
    }
  }
  const speakers = [...new Set(turns.map((turn) => turn.speaker))];
  const txt = [
    `Transcripción de la reunión · ${new Date(startedAt).toLocaleString("es-AR", { timeZone: "Europe/Madrid" })}`,
    `Participantes: ${speakers.join(", ") || "—"}`,
    "",
    ...turns.map((turn) => `[${clock(turn.startMs)}] ${turn.speaker}: ${turn.text}`)
  ].join("\n") + "\n";
  const vtt = ["WEBVTT", "", ...turns.flatMap((turn, index) => [
    String(index + 1),
    `${vttTime(turn.startMs)} --> ${vttTime(Math.max(turn.endMs, turn.startMs + 500))}`,
    `<v ${turn.speaker.replace(/[<>]/g, "")}>${turn.text.replace(/-->/g, "→")}`,
    ""
  ])].join("\n");
  return { txt, vtt, json: { sessionId, startedAt, speakers, segments: turns } };
}

export async function setSessionFlags(q: Queryable, sessionId: string, flags: { transcribing?: boolean; recording?: boolean; egressId?: string | null }) {
  const [row] = await q.query<SessionRow>(
    `UPDATE meet_session SET transcribing = coalesce($2, transcribing), recording = coalesce($3, recording),
            egress_id = CASE WHEN $5 THEN $4 ELSE egress_id END
      WHERE id = $1 RETURNING *`,
    [sessionId, flags.transcribing ?? null, flags.recording ?? null, flags.egressId ?? null, flags.egressId !== undefined]
  );
  return row;
}

export async function saveSessionResult(q: Queryable, sessionId: string, summary: unknown, files: unknown[]) {
  await q.query("UPDATE meet_session SET summary = $2::jsonb, files = $3::jsonb, finalized_at = now() WHERE id = $1", [sessionId, json(summary), json(files)]);
}
