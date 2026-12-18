-- Roomy: base de datos de la asistente personal. No crea miembros, agentes ni capacidades.
-- Cada fila pertenece a una persona y organización; las acciones se hacen con su identidad.

CREATE TABLE roomy_config (
  org_id                 uuid PRIMARY KEY REFERENCES organization (id) ON DELETE CASCADE,
  enabled                boolean NOT NULL DEFAULT false,
  default_name           text NOT NULL DEFAULT 'Roomy' CHECK (char_length(default_name) BETWEEN 1 AND 60),
  default_tone           text NOT NULL DEFAULT 'Curioso, cálido, directo y con opinión. Sigue el estilo de su dueño.'
                         CHECK (char_length(default_tone) BETWEEN 1 AND 600),
  default_locale         text NOT NULL DEFAULT 'es-AR' CHECK (char_length(default_locale) BETWEEN 2 AND 20),
  hourly_reply_limit     integer NOT NULL DEFAULT 40 CHECK (hourly_reply_limit BETWEEN 0 AND 10000),
  daily_cost_limit_usd   numeric(14, 6) NOT NULL DEFAULT 1 CHECK (daily_cost_limit_usd >= 0),
  hourly_wake_limit      integer NOT NULL DEFAULT 5 CHECK (hourly_wake_limit BETWEEN 0 AND 1000),
  updated_by_user_id     uuid REFERENCES app_user (id) ON DELETE SET NULL,
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE roomy_profile (
  id              uuid PRIMARY KEY,
  org_id          uuid NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  user_id         uuid NOT NULL REFERENCES app_user (id) ON DELETE CASCADE,
  enabled         boolean NOT NULL DEFAULT false,
  name_override   text CHECK (name_override IS NULL OR char_length(name_override) BETWEEN 1 AND 60),
  tone_override   text CHECK (tone_override IS NULL OR char_length(tone_override) BETWEEN 1 AND 600),
  locale_override text CHECK (locale_override IS NULL OR char_length(locale_override) BETWEEN 2 AND 20),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, user_id)
);
CREATE INDEX roomy_profile_user_idx ON roomy_profile (user_id);

-- user_id NULL es el interruptor de la organización; con user_id es el de una persona.
-- Una función se habilita sólo si organización y persona la tienen prendida.
CREATE TABLE roomy_feature_switch (
  id                uuid PRIMARY KEY,
  org_id            uuid NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  user_id           uuid REFERENCES app_user (id) ON DELETE CASCADE,
  feature           text NOT NULL CHECK (feature IN ('read', 'create', 'room_write', 'wake')),
  enabled           boolean NOT NULL DEFAULT false,
  updated_by_user_id uuid REFERENCES app_user (id) ON DELETE SET NULL,
  updated_at        timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX roomy_feature_scope_idx
  ON roomy_feature_switch (org_id, (coalesce(user_id, '00000000-0000-0000-0000-000000000000'::uuid)), feature);

CREATE TABLE roomy_thread (
  id              uuid PRIMARY KEY,
  org_id          uuid NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  user_id         uuid NOT NULL REFERENCES app_user (id) ON DELETE CASCADE,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  last_message_at timestamptz,
  UNIQUE (org_id, user_id),
  UNIQUE (id, org_id, user_id)
);

CREATE TABLE roomy_message (
  id               uuid PRIMARY KEY,
  thread_id        uuid NOT NULL,
  org_id           uuid NOT NULL,
  user_id          uuid NOT NULL REFERENCES app_user (id) ON DELETE CASCADE,
  role             text NOT NULL CHECK (role IN ('user', 'assistant', 'event')),
  turn_id          uuid NOT NULL,
  body             text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 20000),
  context_room_id  uuid REFERENCES room (id) ON DELETE SET NULL,
  metadata         jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(metadata) = 'object'),
  created_at       timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (thread_id, org_id, user_id) REFERENCES roomy_thread (id, org_id, user_id) ON DELETE CASCADE
);
CREATE INDEX roomy_message_thread_idx ON roomy_message (thread_id, created_at DESC, id DESC);
CREATE INDEX roomy_message_turn_idx ON roomy_message (turn_id);

CREATE TABLE roomy_memory (
  id                uuid PRIMARY KEY,
  org_id            uuid NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  user_id           uuid NOT NULL REFERENCES app_user (id) ON DELETE CASCADE,
  kind              text NOT NULL DEFAULT 'preference' CHECK (kind IN ('preference', 'fact', 'reminder')),
  content           text NOT NULL CHECK (char_length(content) BETWEEN 1 AND 2000),
  source_message_id uuid REFERENCES roomy_message (id) ON DELETE SET NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX roomy_memory_owner_idx ON roomy_memory (org_id, user_id, created_at DESC);

-- Una confirmación vale sólo para este dueño, este contenido y hasta su vencimiento.
-- El hash se calcula sobre el contenido canónico; si cambia un dato, deja de servir.
CREATE TABLE roomy_confirmation (
  id              uuid PRIMARY KEY,
  org_id          uuid NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  user_id         uuid NOT NULL REFERENCES app_user (id) ON DELETE CASCADE,
  thread_id       uuid NOT NULL,
  action_type     text NOT NULL CHECK (char_length(action_type) BETWEEN 2 AND 80),
  target_room_id  uuid REFERENCES room (id) ON DELETE SET NULL,
  summary         text NOT NULL CHECK (char_length(summary) BETWEEN 1 AND 1000),
  payload         jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  payload_hash    text NOT NULL CHECK (char_length(payload_hash) = 64),
  status          text NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending', 'confirmed', 'cancelled', 'expired', 'consumed')),
  expires_at      timestamptz NOT NULL,
  decided_at      timestamptz,
  consumed_at     timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (thread_id, org_id, user_id) REFERENCES roomy_thread (id, org_id, user_id) ON DELETE CASCADE
);
CREATE INDEX roomy_confirmation_owner_idx ON roomy_confirmation (org_id, user_id, created_at DESC);
CREATE INDEX roomy_confirmation_pending_idx ON roomy_confirmation (org_id, user_id, status, expires_at);

-- Auditoría propia de Roomy. No se usa tool_audit: allí sólo existen personas y agentes.
-- on_behalf_of_user_id es siempre el dueño; la tabla completa identifica a Roomy como actor.
CREATE TABLE roomy_action (
  id                    uuid PRIMARY KEY,
  org_id                uuid NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  user_id               uuid NOT NULL REFERENCES app_user (id) ON DELETE RESTRICT,
  on_behalf_of_user_id  uuid NOT NULL REFERENCES app_user (id) ON DELETE RESTRICT,
  actor_kind            text NOT NULL DEFAULT 'roomy' CHECK (actor_kind = 'roomy'),
  thread_id             uuid NOT NULL,
  message_id            uuid REFERENCES roomy_message (id) ON DELETE SET NULL,
  request_key           text NOT NULL CHECK (char_length(request_key) BETWEEN 1 AND 200),
  action_type           text NOT NULL CHECK (char_length(action_type) BETWEEN 2 AND 80),
  target_room_id        uuid REFERENCES room (id) ON DELETE SET NULL,
  target_type           text,
  target_id             text,
  status                text NOT NULL DEFAULT 'proposed'
                        CHECK (status IN ('proposed', 'pending_confirmation', 'confirmed', 'rejected', 'cancelled', 'executed', 'failed')),
  summary               text NOT NULL DEFAULT '' CHECK (char_length(summary) <= 1000),
  args_hash             text NOT NULL CHECK (char_length(args_hash) = 64),
  confirmation_id       uuid REFERENCES roomy_confirmation (id) ON DELETE SET NULL,
  parent_action_id      uuid REFERENCES roomy_action (id) ON DELETE SET NULL,
  result_summary        text NOT NULL DEFAULT '' CHECK (char_length(result_summary) <= 1000),
  error_code            text,
  cost_usd              numeric(14, 6) NOT NULL DEFAULT 0 CHECK (cost_usd >= 0),
  created_at            timestamptz NOT NULL DEFAULT now(),
  finished_at           timestamptz,
  CHECK (on_behalf_of_user_id = user_id),
  UNIQUE (org_id, user_id, request_key),
  FOREIGN KEY (thread_id, org_id, user_id) REFERENCES roomy_thread (id, org_id, user_id) ON DELETE CASCADE
);
CREATE INDEX roomy_action_owner_idx ON roomy_action (org_id, user_id, created_at DESC);
CREATE INDEX roomy_action_thread_idx ON roomy_action (thread_id, created_at DESC);

-- Despertar de agentes. En esta etapa sólo se guarda la intención: no crea trabajos.
-- depth = 1 y sin padre impiden cadenas: un agente despertado no puede encadenar otro despertar.
CREATE TABLE roomy_wake (
  id                   uuid PRIMARY KEY,
  org_id               uuid NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  owner_user_id        uuid NOT NULL REFERENCES app_user (id) ON DELETE RESTRICT,
  action_id            uuid NOT NULL REFERENCES roomy_action (id) ON DELETE CASCADE,
  thread_id            uuid NOT NULL,
  room_id              uuid NOT NULL REFERENCES room (id) ON DELETE CASCADE,
  agent_id             uuid NOT NULL REFERENCES agent (id) ON DELETE CASCADE,
  reason               text NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 1000),
  status               text NOT NULL DEFAULT 'proposed'
                       CHECK (status IN ('proposed', 'pending_confirmation', 'queued', 'running', 'succeeded', 'failed', 'cancelled')),
  depth                integer NOT NULL DEFAULT 1 CHECK (depth = 1),
  parent_wake_id       uuid REFERENCES roomy_wake (id) ON DELETE SET NULL,
  job_id               uuid REFERENCES job (id) ON DELETE SET NULL,
  cause_job_id         uuid REFERENCES job (id) ON DELETE SET NULL,
  estimated_cost_usd   numeric(14, 6) NOT NULL DEFAULT 0 CHECK (estimated_cost_usd >= 0),
  actual_cost_usd      numeric(14, 6) NOT NULL DEFAULT 0 CHECK (actual_cost_usd >= 0),
  idempotency_key      text NOT NULL CHECK (char_length(idempotency_key) BETWEEN 1 AND 200),
  created_at           timestamptz NOT NULL DEFAULT now(),
  started_at           timestamptz,
  finished_at          timestamptz,
  UNIQUE (org_id, idempotency_key),
  CHECK (parent_wake_id IS NULL),
  FOREIGN KEY (thread_id, org_id, owner_user_id) REFERENCES roomy_thread (id, org_id, user_id) ON DELETE CASCADE
);
CREATE INDEX roomy_wake_owner_idx ON roomy_wake (org_id, owner_user_id, created_at DESC);
CREATE INDEX roomy_wake_room_idx ON roomy_wake (room_id, created_at DESC);

-- Atribución de costo: una llamada existente puede pertenecer a un dueño y a un turno de Roomy.
-- Sigue siendo una sola fila por llamada; los totales por persona, sala u organización son vistas.
ALTER TABLE llm_usage
  ADD COLUMN roomy_owner_user_id uuid REFERENCES app_user (id) ON DELETE RESTRICT,
  ADD COLUMN roomy_turn_id uuid,
  ADD COLUMN roomy_action_id uuid REFERENCES roomy_action (id) ON DELETE SET NULL,
  ADD COLUMN roomy_purpose text;
CREATE INDEX llm_usage_roomy_owner_created ON llm_usage (org_id, roomy_owner_user_id, created_at)
  WHERE roomy_owner_user_id IS NOT NULL;
CREATE INDEX llm_usage_roomy_turn ON llm_usage (roomy_turn_id) WHERE roomy_turn_id IS NOT NULL;
