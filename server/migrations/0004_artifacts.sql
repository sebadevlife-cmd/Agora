-- Piezas de la mesa de trabajo con historial de revisiones inmutable.

-- Tabla de tipos en lugar de CHECK: cada módulo nuevo agrega su tipo con un INSERT
-- en su propia migración, sin tocar esta.
CREATE TABLE artifact_type (
  key    text PRIMARY KEY,
  label  text NOT NULL
);
INSERT INTO artifact_type (key, label) VALUES
  ('poster', 'Cartel'),
  ('document', 'Documento'),
  ('plan', 'Plan'),
  ('deck', 'Presentación'),
  ('reel', 'Reel'),
  ('workflow', 'Flujo de trabajo'),
  ('legal_review', 'Revisión legal'),
  ('case_file', 'Expediente'),
  ('code', 'Código');

CREATE TABLE artifact (
  id                   uuid PRIMARY KEY,
  room_id              uuid NOT NULL REFERENCES room (id) ON DELETE CASCADE,
  type                 text NOT NULL REFERENCES artifact_type (key),
  title                text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 140),
  current_revision_id  uuid,
  revision_count       integer NOT NULL DEFAULT 0,
  created_by_type      text NOT NULL CHECK (created_by_type IN ('human', 'agent')),
  created_by_id        uuid NOT NULL,
  archived_at          timestamptz,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX artifact_room_idx ON artifact (room_id, created_at);

-- Restaurar = crear una revisión nueva con el contenido de otra (restored_from_revision_id).
CREATE TABLE artifact_revision (
  id                         uuid PRIMARY KEY,
  artifact_id                uuid NOT NULL REFERENCES artifact (id) ON DELETE CASCADE,
  number                     integer NOT NULL CHECK (number >= 1),
  label                      text NOT NULL,
  content                    jsonb NOT NULL,
  author_type                text NOT NULL CHECK (author_type IN ('human', 'agent')),
  author_id                  uuid NOT NULL,
  note                       text NOT NULL DEFAULT '',
  parent_revision_id         uuid REFERENCES artifact_revision (id),
  restored_from_revision_id  uuid REFERENCES artifact_revision (id),
  created_at                 timestamptz NOT NULL DEFAULT now(),
  UNIQUE (artifact_id, number)
);

ALTER TABLE artifact
  ADD CONSTRAINT artifact_current_revision_fk
  FOREIGN KEY (current_revision_id) REFERENCES artifact_revision (id)
  DEFERRABLE INITIALLY DEFERRED;
