-- Roomy etapa 3: borradores, eventos, recordatorios y documentos locales.
-- Son datos privados del dueño: no publican en salas ni tocan calendarios externos.
-- Las acciones que publican o aplican un cambio a la sala usan roomy_confirmation.

CREATE TABLE roomy_draft (
  id                  uuid PRIMARY KEY,
  org_id              uuid NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  user_id             uuid NOT NULL REFERENCES app_user (id) ON DELETE CASCADE,
  kind                text NOT NULL CHECK (kind IN ('message', 'document')),
  target_room_id      uuid REFERENCES room (id) ON DELETE SET NULL,
  title               text NOT NULL DEFAULT '' CHECK (char_length(title) <= 200),
  body                text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 20000),
  status              text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'discarded')),
  source_action_id    uuid REFERENCES roomy_action (id) ON DELETE SET NULL,
  published_target_id uuid,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX roomy_draft_owner_idx ON roomy_draft (org_id, user_id, created_at DESC);

CREATE TABLE roomy_event (
  id               uuid PRIMARY KEY,
  org_id           uuid NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  user_id          uuid NOT NULL REFERENCES app_user (id) ON DELETE CASCADE,
  room_id          uuid REFERENCES room (id) ON DELETE SET NULL,
  title            text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 200),
  description      text NOT NULL DEFAULT '' CHECK (char_length(description) <= 8000),
  starts_at        timestamptz NOT NULL,
  ends_at          timestamptz,
  location         text NOT NULL DEFAULT '' CHECK (char_length(location) <= 300),
  status           text NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled', 'cancelled')),
  source_action_id uuid REFERENCES roomy_action (id) ON DELETE SET NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_at IS NULL OR ends_at >= starts_at)
);
CREATE INDEX roomy_event_owner_idx ON roomy_event (org_id, user_id, starts_at);

CREATE TABLE roomy_reminder (
  id               uuid PRIMARY KEY,
  org_id           uuid NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  user_id          uuid NOT NULL REFERENCES app_user (id) ON DELETE CASCADE,
  room_id          uuid REFERENCES room (id) ON DELETE SET NULL,
  text             text NOT NULL CHECK (char_length(text) BETWEEN 1 AND 1000),
  remind_at        timestamptz NOT NULL,
  status           text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done', 'cancelled')),
  source_action_id uuid REFERENCES roomy_action (id) ON DELETE SET NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX roomy_reminder_owner_idx ON roomy_reminder (org_id, user_id, remind_at);
