-- Soul: manifiesto de la forma de trabajar de cada sala. La fila con room_id NULL es el
-- Soul por defecto de la organización; una sala sin fila propia lo hereda.

CREATE TABLE soul (
  id               uuid PRIMARY KEY,
  org_id           uuid NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  room_id          uuid REFERENCES room (id) ON DELETE CASCADE,
  version          integer NOT NULL CHECK (version >= 1),
  markdown         text NOT NULL DEFAULT '' CHECK (char_length(markdown) <= 40000),
  fields           jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(fields) = 'object'),
  updated_by_type  text NOT NULL CHECK (updated_by_type IN ('human', 'agent')),
  updated_by_id    uuid NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX soul_org_default_key ON soul (org_id) WHERE room_id IS NULL;
CREATE UNIQUE INDEX soul_room_key ON soul (room_id) WHERE room_id IS NOT NULL;

-- Historial inmutable: cada guardado deja una versión.
CREATE TABLE soul_version (
  id           uuid PRIMARY KEY,
  soul_id      uuid NOT NULL REFERENCES soul (id) ON DELETE CASCADE,
  version      integer NOT NULL,
  markdown     text NOT NULL,
  fields       jsonb NOT NULL,
  note         text NOT NULL DEFAULT '' CHECK (char_length(note) <= 500),
  author_type  text NOT NULL CHECK (author_type IN ('human', 'agent')),
  author_id    uuid NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (soul_id, version)
);
