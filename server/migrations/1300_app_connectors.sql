-- Conectores creados por los superadmins (tool connector.create).
-- Los campos son nombres de secretos de la bóveda: el valor se carga con la
-- UI de secretos o PUT /secrets/:name, nunca desde el conector.

CREATE TABLE IF NOT EXISTS app_connector (
  id        text PRIMARY KEY,
  org_id    uuid NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  name      text NOT NULL,
  "group"   text NOT NULL DEFAULT '',
  summary   text,
  enabled   boolean NOT NULL DEFAULT true,
  fields    jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
