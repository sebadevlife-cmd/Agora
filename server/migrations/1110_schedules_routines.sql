-- Rutinas: expresiones cron con zona horaria IANA que disparan un flujo o una tarea de agente.
-- Cada franja (schedule_id, slot_at) se registra una sola vez: un reinicio nunca la repite.

CREATE TABLE schedule (
  id               uuid PRIMARY KEY,
  org_id           uuid NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  room_id          uuid NOT NULL REFERENCES room (id) ON DELETE CASCADE,
  name             text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
  description      text NOT NULL DEFAULT '' CHECK (char_length(description) <= 500),
  cron             text NOT NULL CHECK (char_length(cron) <= 120),
  timezone         text NOT NULL DEFAULT 'Europe/Madrid',
  target_type      text NOT NULL CHECK (target_type IN ('workflow', 'agent_task')),
  target           jsonb NOT NULL CHECK (jsonb_typeof(target) = 'object'),
  enabled          boolean NOT NULL DEFAULT true,
  catch_up         text NOT NULL DEFAULT 'skip' CHECK (catch_up IN ('skip', 'run_once')),
  overlap          text NOT NULL DEFAULT 'skip' CHECK (overlap IN ('skip', 'allow')),
  jitter_seconds   integer NOT NULL DEFAULT 0 CHECK (jitter_seconds BETWEEN 0 AND 3600),
  next_run_at      timestamptz,
  last_slot_at     timestamptz,
  seed_key         text,
  created_by_type  text NOT NULL CHECK (created_by_type IN ('human', 'agent')),
  created_by_id    uuid NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX schedule_due_idx ON schedule (next_run_at) WHERE enabled;
CREATE INDEX schedule_room_idx ON schedule (room_id, created_at);
CREATE UNIQUE INDEX schedule_seed_key ON schedule (org_id, seed_key) WHERE seed_key IS NOT NULL;

CREATE TABLE schedule_run (
  id               uuid PRIMARY KEY,
  schedule_id      uuid NOT NULL REFERENCES schedule (id) ON DELETE CASCADE,
  org_id           uuid NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  room_id          uuid NOT NULL REFERENCES room (id) ON DELETE CASCADE,
  slot_at          timestamptz NOT NULL,
  run_at           timestamptz NOT NULL,
  idempotency_key  text NOT NULL,
  trigger          text NOT NULL DEFAULT 'cron' CHECK (trigger IN ('cron', 'catch_up', 'manual')),
  status           text NOT NULL CHECK (status IN ('queued', 'started', 'skipped_overlap', 'skipped_catch_up', 'failed')),
  job_id           uuid,
  workflow_run_id  uuid,
  agent_job_id     uuid,
  error            jsonb,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (schedule_id, slot_at),
  UNIQUE (idempotency_key)
);
CREATE INDEX schedule_run_history_idx ON schedule_run (schedule_id, slot_at DESC);
