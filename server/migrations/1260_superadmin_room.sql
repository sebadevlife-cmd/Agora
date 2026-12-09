-- Sala exclusiva de Superadmin protegida con contraseña + 2FA (TOTP)

ALTER TABLE room
  ADD COLUMN IF NOT EXISTS is_superadmin boolean NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS superadmin_totp (
  person_id uuid PRIMARY KEY REFERENCES app_user(id) ON DELETE CASCADE,
  secret_enc text NOT NULL,
  enabled boolean NOT NULL DEFAULT false,
  failed_attempts integer NOT NULL DEFAULT 0,
  locked_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  verified_at timestamptz
);

CREATE TABLE IF NOT EXISTS superadmin_session (
  id uuid PRIMARY KEY,
  person_id uuid NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS superadmin_session_person_idx
  ON superadmin_session(person_id, expires_at);
