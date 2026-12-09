-- Drive: archivos subidos o trabajados en cada sala. El contenido vive en el driver de
-- almacenamiento (disco local o S3); acá sólo la metadata.

CREATE TABLE drive_file (
  id                    uuid PRIMARY KEY,
  org_id                uuid NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  room_id               uuid NOT NULL REFERENCES room (id) ON DELETE CASCADE,
  folder                text NOT NULL DEFAULT '' CHECK (char_length(folder) <= 200),
  name                  text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 200),
  mime                  text NOT NULL CHECK (char_length(mime) BETWEEN 1 AND 120),
  size                  bigint NOT NULL CHECK (size >= 0),
  sha256                text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  storage_driver        text NOT NULL CHECK (storage_driver IN ('local', 's3')),
  storage_key           text NOT NULL,
  uploaded_by_type      text NOT NULL CHECK (uploaded_by_type IN ('human', 'agent')),
  uploaded_by_id        uuid NOT NULL,
  message_id            uuid REFERENCES message (id) ON DELETE SET NULL,
  artifact_revision_id  uuid REFERENCES artifact_revision (id) ON DELETE SET NULL,
  deleted_at            timestamptz,
  created_at            timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX drive_file_room_idx ON drive_file (room_id, created_at DESC) WHERE deleted_at IS NULL;
CREATE INDEX drive_file_message_idx ON drive_file (message_id) WHERE message_id IS NOT NULL;
