-- Bóveda de secretos por organización. El valor se guarda cifrado con AES-256-GCM
-- (clave maestra VAULT_MASTER_KEY); la API nunca lo devuelve. Las herramientas y
-- conectores lo referencian por nombre.

CREATE TABLE vault_secret (
  id               uuid PRIMARY KEY,
  org_id           uuid NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  name             text NOT NULL CHECK (name ~ '^[a-z0-9][a-z0-9_.-]{0,62}$'),
  description      text NOT NULL DEFAULT '' CHECK (char_length(description) <= 300),
  -- "v1:<iv>:<tag>:<ciphertext>" en base64url; AAD = org_id:name.
  ciphertext       text NOT NULL,
  key_id           text NOT NULL DEFAULT 'v1',
  created_by_type  text NOT NULL CHECK (created_by_type IN ('human', 'agent')),
  created_by_id    uuid NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  last_used_at     timestamptz,
  UNIQUE (org_id, name)
);
