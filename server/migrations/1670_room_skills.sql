-- Skills de wondelai asignadas por sala. Las de pack entran con source = 'pack';
-- si una persona las desactiva, la fila queda con enabled = false y el seed no la reactiva.

CREATE TABLE room_skill (
  room_id       uuid NOT NULL REFERENCES room (id) ON DELETE CASCADE,
  org_id        uuid NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  skill_key     text NOT NULL CHECK (skill_key ~ '^[a-z0-9][a-z0-9-]{1,62}$'),
  enabled       boolean NOT NULL DEFAULT true,
  source        text NOT NULL DEFAULT 'sala' CHECK (source IN ('pack', 'sala')),
  added_by_type text NOT NULL CHECK (added_by_type IN ('human', 'agent')),
  added_by_id   uuid NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (room_id, skill_key)
);

CREATE INDEX room_skill_org_idx ON room_skill (org_id);
