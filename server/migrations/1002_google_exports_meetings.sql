-- Exportaciones de piezas a Docs/Slides/Sheets y reuniones de Google Meet creadas o importadas desde una sala.

CREATE TABLE google_export (
  id                 uuid PRIMARY KEY,
  org_id             uuid NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  room_id            uuid NOT NULL REFERENCES room (id) ON DELETE CASCADE,
  artifact_id        uuid NOT NULL REFERENCES artifact (id) ON DELETE CASCADE,
  revision_id        uuid REFERENCES artifact_revision (id) ON DELETE SET NULL,
  target             text NOT NULL CHECK (target IN ('docs', 'slides', 'sheets')),
  google_file_id     text NOT NULL,
  web_view_link      text,
  connection_id      uuid REFERENCES google_connection (id) ON DELETE SET NULL,
  on_behalf_of       uuid,
  exported_by_type   text NOT NULL CHECK (exported_by_type IN ('human', 'agent')),
  exported_by_id     uuid NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);
-- Una pieza tiene a lo sumo un archivo vinculado por destino: exportar de nuevo lo actualiza.
CREATE UNIQUE INDEX google_export_artifact_target_idx ON google_export (artifact_id, target);

CREATE TABLE google_meeting (
  id                 uuid PRIMARY KEY,
  org_id             uuid NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  room_id            uuid NOT NULL REFERENCES room (id) ON DELETE CASCADE,
  calendar_event_id  text,
  meeting_code       text,
  meet_url           text,
  title              text NOT NULL DEFAULT '',
  starts_at          timestamptz,
  ends_at            timestamptz,
  status             text NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled', 'importing', 'imported', 'error')),
  conference_record  text,
  transcript_file_id uuid REFERENCES drive_file (id) ON DELETE SET NULL,
  summary_job_id     uuid,
  last_error         text,
  created_by_type    text NOT NULL CHECK (created_by_type IN ('human', 'agent')),
  created_by_id      uuid NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX google_meeting_room_idx ON google_meeting (room_id, created_at DESC);
CREATE UNIQUE INDEX google_meeting_code_idx ON google_meeting (room_id, meeting_code) WHERE meeting_code IS NOT NULL;
