-- Roomy etapa 4: mover trabajo entre salas sin despertar agentes.
-- Los seguimientos con dueño humano y los handoffs se registran aparte de la auditoría.

ALTER TABLE roomy_event
  ADD COLUMN owner_type text CHECK (owner_type IS NULL OR owner_type = 'human'),
  ADD COLUMN owner_id uuid REFERENCES app_user (id) ON DELETE SET NULL,
  ADD CONSTRAINT roomy_event_owner_pair CHECK ((owner_type IS NULL) = (owner_id IS NULL));

CREATE INDEX roomy_event_assignee_idx ON roomy_event (org_id, user_id, owner_id, starts_at);

CREATE TABLE roomy_handoff (
  id              uuid PRIMARY KEY,
  org_id          uuid NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  user_id         uuid NOT NULL REFERENCES app_user (id) ON DELETE CASCADE,
  from_room_id    uuid REFERENCES room (id) ON DELETE SET NULL,
  to_room_id      uuid NOT NULL REFERENCES room (id) ON DELETE CASCADE,
  summary         text NOT NULL CHECK (char_length(summary) BETWEEN 1 AND 11000),
  message_id      uuid REFERENCES message (id) ON DELETE SET NULL,
  confirmation_id uuid REFERENCES roomy_confirmation (id) ON DELETE SET NULL,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX roomy_handoff_owner_idx ON roomy_handoff (org_id, user_id, created_at DESC);
CREATE INDEX roomy_handoff_to_room_idx ON roomy_handoff (to_room_id, created_at DESC);
