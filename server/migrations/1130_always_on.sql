-- Always-on: el agente duerme. Un evento o un temporizador abre una sesión corta
-- y la cierra. La memoria y la bandeja de salida sobreviven entre sesiones.

CREATE TABLE agent_inbox (
  id               uuid PRIMARY KEY,
  org_id           uuid NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  room_id          uuid NOT NULL REFERENCES room (id) ON DELETE CASCADE,
  agent_id         uuid NOT NULL REFERENCES agent (id) ON DELETE CASCADE,
  source           text NOT NULL CHECK (source IN ('webhook', 'timer', 'schedule', 'message', 'manual')),
  summary          text NOT NULL CHECK (char_length(summary) BETWEEN 1 AND 500),
  detail           text NOT NULL DEFAULT '' CHECK (char_length(detail) <= 4000),
  idempotency_key  text NOT NULL,
  status           text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'claimed', 'done', 'failed')),
  job_id           uuid,
  not_before       timestamptz NOT NULL DEFAULT now(),
  created_by_type  text NOT NULL CHECK (created_by_type IN ('human', 'agent')),
  created_by_id    uuid NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, idempotency_key)
);
CREATE INDEX agent_inbox_due_idx ON agent_inbox (not_before, created_at) WHERE status = 'pending';

CREATE TABLE agent_timer (
  id               uuid PRIMARY KEY,
  org_id           uuid NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  room_id          uuid NOT NULL REFERENCES room (id) ON DELETE CASCADE,
  agent_id         uuid NOT NULL REFERENCES agent (id) ON DELETE CASCADE,
  name             text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
  instruction      text NOT NULL CHECK (char_length(instruction) BETWEEN 1 AND 4000),
  fire_at          timestamptz NOT NULL,
  status           text NOT NULL DEFAULT 'armed' CHECK (status IN ('armed', 'fired', 'cancelled')),
  idempotency_key  text NOT NULL,
  inbox_id         uuid REFERENCES agent_inbox (id) ON DELETE SET NULL,
  created_by_type  text NOT NULL CHECK (created_by_type IN ('human', 'agent')),
  created_by_id    uuid NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, idempotency_key)
);
CREATE INDEX agent_timer_due_idx ON agent_timer (fire_at) WHERE status = 'armed';

CREATE TABLE agent_memory (
  org_id      uuid NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  room_id     uuid NOT NULL REFERENCES room (id) ON DELETE CASCADE,
  agent_id    uuid NOT NULL REFERENCES agent (id) ON DELETE CASCADE,
  path        text NOT NULL CHECK (char_length(path) BETWEEN 1 AND 120),
  content     text NOT NULL DEFAULT '' CHECK (char_length(content) <= 20000),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (agent_id, room_id, path)
);

CREATE TABLE agent_outbox (
  id           uuid PRIMARY KEY,
  org_id       uuid NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  room_id      uuid NOT NULL REFERENCES room (id) ON DELETE CASCADE,
  agent_id     uuid NOT NULL REFERENCES agent (id) ON DELETE CASCADE,
  job_id       uuid NOT NULL UNIQUE,
  inbox_id     uuid REFERENCES agent_inbox (id) ON DELETE SET NULL,
  outcome      text NOT NULL CHECK (outcome IN ('message', 'silent', 'confirm')),
  body         text NOT NULL DEFAULT '' CHECK (char_length(body) <= 12000),
  message_id   uuid,
  created_at   timestamptz NOT NULL DEFAULT now()
);
