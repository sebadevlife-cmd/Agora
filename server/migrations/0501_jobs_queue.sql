-- Cola de trabajos respaldada por Postgres (FOR UPDATE SKIP LOCKED). Con REDIS_URL,
-- BullMQ sólo transporta los ids: el estado y la idempotencia siguen viviendo acá.

CREATE TABLE job (
  id               uuid PRIMARY KEY,
  org_id           uuid NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  room_id          uuid REFERENCES room (id) ON DELETE CASCADE,
  agent_id         uuid REFERENCES agent (id) ON DELETE SET NULL,
  kind             text NOT NULL,
  idempotency_key  text NOT NULL CHECK (char_length(idempotency_key) BETWEEN 1 AND 300),
  payload          jsonb NOT NULL DEFAULT '{}'::jsonb,
  status           text NOT NULL DEFAULT 'queued'
                   CHECK (status IN ('queued', 'running', 'waiting', 'succeeded', 'failed', 'cancelled')),
  attempts         integer NOT NULL DEFAULT 0,
  max_attempts     integer NOT NULL DEFAULT 5 CHECK (max_attempts >= 1),
  run_at           timestamptz NOT NULL DEFAULT now(),
  locked_by        text,
  locked_until     timestamptz,
  dispatched_at    timestamptz,
  progress         jsonb,
  result           jsonb,
  error            jsonb,
  created_by_type  text CHECK (created_by_type IN ('human', 'agent')),
  created_by_id    uuid,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  finished_at      timestamptz,
  UNIQUE (org_id, kind, idempotency_key)
);
CREATE INDEX job_due_idx ON job (status, run_at);
CREATE INDEX job_room_idx ON job (room_id, created_at DESC);

-- Resultado confirmado de cada paso. Se inserta en la misma transacción que el efecto
-- (revisión, mensaje...), así un reintento tras una caída encuentra el resultado y no repite.
CREATE TABLE job_step_result (
  job_id      uuid NOT NULL REFERENCES job (id) ON DELETE CASCADE,
  step_key    text NOT NULL,
  result      jsonb NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (job_id, step_key)
);
