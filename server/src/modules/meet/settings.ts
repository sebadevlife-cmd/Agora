import { z } from "zod";
import { requireRoomAccess } from "../../lib/access.ts";
import type { Db, Queryable } from "../../lib/db.ts";
import { badRequest, forbidden } from "../../lib/errors.ts";
import { emit } from "../../lib/outbox.ts";
import type { Actor } from "../../lib/principal.ts";
import { MeetEvents } from "./events.ts";

interface SettingRow {
  room_id: string;
  transcription_enabled: boolean;
  recording_enabled: boolean;
  recording_consent_at: Date | null;
  scribe_auto_join: boolean;
  retention_days: number;
  agent_speak_policy: "addressed" | "push_to_talk";
  updated_at: Date;
}

export interface MeetSettings {
  /** El Escriba puede transcribir (y los agentes escuchar) en esta sala. */
  transcriptionEnabled: boolean;
  /** Grabación con Egress. Apagada por defecto; exige confirmar el consentimiento. */
  recordingEnabled: boolean;
  recordingConsentAt: string | null;
  /** El Escriba entra solo cuando empieza una reunión. */
  scribeAutoJoin: boolean;
  /** Días que se guardan las transcripciones (los archivos de Drive siguen su propio ciclo). */
  retentionDays: number;
  /** addressed: el agente habla si lo nombran. push_to_talk: sólo si alguien lo activa. */
  agentSpeakPolicy: "addressed" | "push_to_talk";
}

export const DEFAULT_SETTINGS: MeetSettings = {
  transcriptionEnabled: true,
  recordingEnabled: false,
  recordingConsentAt: null,
  scribeAutoJoin: false,
  retentionDays: 90,
  agentSpeakPolicy: "addressed"
};

const toSettings = (row: SettingRow | undefined): MeetSettings => row
  ? {
      transcriptionEnabled: row.transcription_enabled,
      recordingEnabled: row.recording_enabled,
      recordingConsentAt: row.recording_consent_at ? new Date(row.recording_consent_at).toISOString() : null,
      scribeAutoJoin: row.scribe_auto_join,
      retentionDays: row.retention_days,
      agentSpeakPolicy: row.agent_speak_policy
    }
  : { ...DEFAULT_SETTINGS };

export async function loadSettings(q: Queryable, roomId: string): Promise<MeetSettings> {
  const [row] = await q.query<SettingRow>("SELECT * FROM meet_room_setting WHERE room_id = $1", [roomId]);
  return toSettings(row);
}

export const settingsPatchSchema = z.object({
  transcriptionEnabled: z.boolean().optional(),
  recordingEnabled: z.boolean().optional(),
  /** Obligatorio en true para encender la grabación: quien la activa confirma que avisó y obtuvo consentimiento. */
  recordingConsent: z.boolean().optional(),
  scribeAutoJoin: z.boolean().optional(),
  retentionDays: z.number().int().min(1).max(3650).optional(),
  agentSpeakPolicy: z.enum(["addressed", "push_to_talk"]).optional()
});

export async function getSettings(q: Queryable, actor: Actor, roomId: string) {
  const { room } = await requireRoomAccess(q, actor, roomId);
  return loadSettings(q, room.id);
}

/** Privacidad de la reunión: sólo personas owner. */
export async function updateSettings(db: Db, actor: Actor, roomId: string, patch: z.infer<typeof settingsPatchSchema>) {
  return db.tx(async (q) => {
    const { room } = await requireRoomAccess(q, actor, roomId, "manage");
    if (actor.principal.type !== "human") throw forbidden("Sólo una persona puede cambiar la privacidad de la reunión.");
    const current = await loadSettings(q, room.id);
    const turningOnRecording = patch.recordingEnabled === true && !current.recordingEnabled;
    if (turningOnRecording && patch.recordingConsent !== true) {
      throw badRequest("recording_consent_required", "Para grabar, confirmá que el equipo y los invitados saben que la reunión se graba (recordingConsent: true).");
    }
    const next: MeetSettings = {
      transcriptionEnabled: patch.transcriptionEnabled ?? current.transcriptionEnabled,
      recordingEnabled: patch.recordingEnabled ?? current.recordingEnabled,
      recordingConsentAt: turningOnRecording ? new Date().toISOString() : patch.recordingEnabled === false ? null : current.recordingConsentAt,
      scribeAutoJoin: patch.scribeAutoJoin ?? current.scribeAutoJoin,
      retentionDays: patch.retentionDays ?? current.retentionDays,
      agentSpeakPolicy: patch.agentSpeakPolicy ?? current.agentSpeakPolicy
    };
    if (next.scribeAutoJoin && !next.transcriptionEnabled) next.scribeAutoJoin = false;
    await q.query(
      `INSERT INTO meet_room_setting (room_id, transcription_enabled, recording_enabled, recording_consent_at, scribe_auto_join, retention_days,
                                      agent_speak_policy, updated_by_type, updated_by_id, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, now())
       ON CONFLICT (room_id) DO UPDATE SET transcription_enabled = EXCLUDED.transcription_enabled, recording_enabled = EXCLUDED.recording_enabled,
         recording_consent_at = EXCLUDED.recording_consent_at, scribe_auto_join = EXCLUDED.scribe_auto_join, retention_days = EXCLUDED.retention_days,
         agent_speak_policy = EXCLUDED.agent_speak_policy, updated_by_type = EXCLUDED.updated_by_type, updated_by_id = EXCLUDED.updated_by_id, updated_at = now()`,
      [room.id, next.transcriptionEnabled, next.recordingEnabled, next.recordingConsentAt, next.scribeAutoJoin, next.retentionDays,
        next.agentSpeakPolicy, actor.principal.type, actor.principal.id]
    );
    await emit(q, { orgId: actor.orgId, roomId: room.id, type: MeetEvents.settingsUpdated, payload: { settings: next }, actor: actor.principal });
    return next;
  });
}
