-- Estado de los conectores simulados (GitHub, Git, n8n, deploy, servidores) del pack
-- AI Factory. Sin credenciales las tools trabajan contra esta tabla: el comportamiento
-- es determinista, sobrevive a reinicios y queda aislado por organización.
CREATE TABLE aifactory_mock_state (
  org_id      uuid NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  provider    text NOT NULL CHECK (provider ~ '^[a-z][a-z0-9_]*$'),
  key         text NOT NULL CHECK (char_length(key) BETWEEN 1 AND 300),
  data        jsonb NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, provider, key)
);
