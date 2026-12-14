-- Google Workspace: conexiones por organización (OAuth por persona o cuenta de servicio con
-- delegación de dominio) y estados OAuth de un solo uso con PKCE. Los tokens de refresco y
-- las claves de la cuenta de servicio viven cifrados en vault_secret (secret_name), nunca acá.

CREATE TABLE google_connection (
  id              uuid PRIMARY KEY,
  org_id          uuid NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  kind            text NOT NULL CHECK (kind IN ('oauth_user', 'service_account')),
  -- Persona dueña de la conexión OAuth (los agentes actúan "en nombre de" ella).
  user_id         uuid REFERENCES app_user (id) ON DELETE CASCADE,
  google_email    text NOT NULL DEFAULT '',
  google_subject  text NOT NULL DEFAULT '',
  -- Dominio de Workspace para la delegación (sólo service_account).
  domain          text NOT NULL DEFAULT '',
  scopes          text[] NOT NULL DEFAULT '{}',
  secret_name     text NOT NULL,
  status          text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'error', 'revoked')),
  last_error      text,
  created_by_id   uuid,
  last_used_at    timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CHECK ((kind = 'oauth_user') = (user_id IS NOT NULL))
);
CREATE UNIQUE INDEX google_connection_user_idx ON google_connection (org_id, user_id) WHERE kind = 'oauth_user';
CREATE UNIQUE INDEX google_connection_sa_idx ON google_connection (org_id) WHERE kind = 'service_account';

CREATE TABLE google_oauth_state (
  -- sha256 del parámetro state: el valor en claro sólo viaja por el navegador.
  state_hash      text PRIMARY KEY,
  org_id          uuid NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  user_id         uuid NOT NULL REFERENCES app_user (id) ON DELETE CASCADE,
  -- code_verifier de PKCE sellado con la clave de la bóveda.
  verifier_sealed text NOT NULL,
  scopes          text[] NOT NULL,
  redirect_to     text NOT NULL DEFAULT '/',
  expires_at      timestamptz NOT NULL,
  used_at         timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX google_oauth_state_expiry_idx ON google_oauth_state (expires_at);

-- Efectos externos idempotentes (enviar mail, compartir, crear eventos...): la clave del paso
-- del trabajo se registra antes de llamar a Google para no repetir el efecto en un reintento.
CREATE TABLE google_action (
  id               uuid PRIMARY KEY,
  org_id           uuid NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  room_id          uuid REFERENCES room (id) ON DELETE CASCADE,
  kind             text NOT NULL,
  idempotency_key  text NOT NULL,
  status           text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done', 'failed')),
  result           jsonb,
  actor_type       text NOT NULL CHECK (actor_type IN ('human', 'agent')),
  actor_id         uuid NOT NULL,
  on_behalf_of     uuid,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, kind, idempotency_key)
);
