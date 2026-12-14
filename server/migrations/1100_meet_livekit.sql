-- Meet con LiveKit: ajustes de privacidad por sala, sesiones (de room_started a room_finished),
-- presencia según los webhooks, transcripción por hablante, invitaciones a externos,
-- agentes despachados a la llamada y tokens de servicio del worker de voz.

CREATE TABLE meet_room_setting (
  room_id               uuid PRIMARY KEY REFERENCES room (id) ON DELETE CASCADE,
  transcription_enabled boolean NOT NULL DEFAULT true,
  recording_enabled     boolean NOT NULL DEFAULT false,
  recording_consent_at  timestamptz,
  scribe_auto_join      boolean NOT NULL DEFAULT false,
  retention_days        integer NOT NULL DEFAULT 90 CHECK (retention_days BETWEEN 1 AND 3650),
  agent_speak_policy    text NOT NULL DEFAULT 'addressed' CHECK (agent_speak_policy IN ('addressed', 'push_to_talk')),
  updated_by_type       text CHECK (updated_by_type IN ('human', 'agent')),
  updated_by_id         uuid,
  updated_at            timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE meet_session (
  id                uuid PRIMARY KEY,
  org_id            uuid NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  room_id           uuid NOT NULL REFERENCES room (id) ON DELETE CASCADE,
  livekit_room      text NOT NULL,
  livekit_sid       text,
  status            text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'finished')),
  transcribing      boolean NOT NULL DEFAULT false,
  recording         boolean NOT NULL DEFAULT false,
  egress_id         text,
  started_at        timestamptz NOT NULL DEFAULT now(),
  finished_at       timestamptz,
  finalized_at      timestamptz,
  summary           jsonb,
  files             jsonb NOT NULL DEFAULT '[]'::jsonb
);
CREATE UNIQUE INDEX meet_session_sid_key ON meet_session (livekit_sid) WHERE livekit_sid IS NOT NULL;
CREATE UNIQUE INDEX meet_session_active_key ON meet_session (room_id) WHERE status = 'active';
CREATE INDEX meet_session_room_idx ON meet_session (room_id, started_at DESC);

-- Quién está conectado según LiveKit (incluye invitados y agentes).
CREATE TABLE meet_live_participant (
  room_id         uuid NOT NULL REFERENCES room (id) ON DELETE CASCADE,
  identity        text NOT NULL,
  session_id      uuid REFERENCES meet_session (id) ON DELETE SET NULL,
  kind            text NOT NULL CHECK (kind IN ('human', 'agent', 'guest')),
  principal_type  text CHECK (principal_type IN ('human', 'agent')),
  principal_id    uuid,
  name            text NOT NULL DEFAULT '',
  joined_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (room_id, identity)
);

CREATE TABLE meet_transcript_segment (
  id               uuid PRIMARY KEY,
  session_id       uuid NOT NULL REFERENCES meet_session (id) ON DELETE CASCADE,
  room_id          uuid NOT NULL REFERENCES room (id) ON DELETE CASCADE,
  seq              bigserial,
  speaker_identity text NOT NULL,
  speaker_name     text NOT NULL,
  principal_type   text CHECK (principal_type IN ('human', 'agent')),
  principal_id     uuid,
  text             text NOT NULL CHECK (char_length(text) BETWEEN 1 AND 8000),
  start_ms         integer NOT NULL DEFAULT 0,
  end_ms           integer NOT NULL DEFAULT 0,
  client_key       text,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX meet_transcript_session_idx ON meet_transcript_segment (session_id, start_ms, seq);
CREATE UNIQUE INDEX meet_transcript_client_key ON meet_transcript_segment (session_id, client_key) WHERE client_key IS NOT NULL;

CREATE TABLE meet_guest_link (
  id               uuid PRIMARY KEY,
  org_id           uuid NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  room_id          uuid NOT NULL REFERENCES room (id) ON DELETE CASCADE,
  label            text CHECK (char_length(label) <= 120),
  can_publish      boolean NOT NULL DEFAULT true,
  expires_at       timestamptz NOT NULL,
  revoked_at       timestamptz,
  created_by_type  text NOT NULL CHECK (created_by_type IN ('human', 'agent')),
  created_by_id    uuid NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX meet_guest_link_room_idx ON meet_guest_link (room_id, created_at DESC);

CREATE TABLE meet_agent_dispatch (
  id               uuid PRIMARY KEY,
  org_id           uuid NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  room_id          uuid NOT NULL REFERENCES room (id) ON DELETE CASCADE,
  session_id       uuid REFERENCES meet_session (id) ON DELETE SET NULL,
  agent_id         uuid NOT NULL REFERENCES agent (id) ON DELETE CASCADE,
  role             text NOT NULL CHECK (role IN ('scribe', 'specialist')),
  livekit_dispatch text,
  status           text NOT NULL DEFAULT 'requested' CHECK (status IN ('requested', 'joined', 'left', 'failed', 'cancelled')),
  error            text,
  requested_by_type text CHECK (requested_by_type IN ('human', 'agent')),
  requested_by_id  uuid,
  created_at       timestamptz NOT NULL DEFAULT now(),
  joined_at        timestamptz,
  left_at          timestamptz
);
CREATE INDEX meet_agent_dispatch_room_idx ON meet_agent_dispatch (room_id, created_at DESC);

-- Tokens del worker de voz: alcance (org, sala, agente, permisos), vencimiento y rotación.
CREATE TABLE service_token (
  id           uuid PRIMARY KEY,
  org_id       uuid NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  room_id      uuid REFERENCES room (id) ON DELETE CASCADE,
  agent_id     uuid REFERENCES agent (id) ON DELETE CASCADE,
  dispatch_id  uuid REFERENCES meet_agent_dispatch (id) ON DELETE CASCADE,
  scopes       text[] NOT NULL,
  token_hash   text NOT NULL UNIQUE,
  expires_at   timestamptz NOT NULL,
  revoked_at   timestamptz,
  rotated_from uuid,
  last_used_at timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now()
);

-- Deduplica webhooks (LiveKit reintenta).
CREATE TABLE meet_webhook_event (
  id           text PRIMARY KEY,
  event        text NOT NULL,
  received_at  timestamptz NOT NULL DEFAULT now()
);

-- Cursor del disparador de comandos de chat ("invitá a Clara a la reunión").
CREATE TABLE meet_trigger_state (
  id           integer PRIMARY KEY CHECK (id = 1),
  cursor       bigint NOT NULL DEFAULT 0,
  initialized  boolean NOT NULL DEFAULT false
);
INSERT INTO meet_trigger_state (id) VALUES (1);
