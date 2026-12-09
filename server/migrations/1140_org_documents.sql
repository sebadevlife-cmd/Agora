-- Datos de la empresa y los documentos que los agentes pueden buscar en cualquier sala.

ALTER TABLE organization
  ADD COLUMN summary text NOT NULL DEFAULT '' CHECK (char_length(summary) <= 1000);

CREATE TABLE org_document (
  id               uuid PRIMARY KEY,
  org_id           uuid NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  title            text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 200),
  kind             text NOT NULL CHECK (kind IN ('text', 'file')),
  body             text NOT NULL DEFAULT '' CHECK (char_length(body) <= 80000),
  file_name        text,
  mime             text,
  size             integer NOT NULL DEFAULT 0 CHECK (size >= 0),
  storage_key      text,
  created_by_type  text NOT NULL CHECK (created_by_type IN ('human', 'agent')),
  created_by_id    uuid NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX org_document_org_idx ON org_document (org_id, created_at DESC);
