-- Conector AWS multi-servicio: una conexión por organización, credenciales
-- temporales por STS AssumeRole con ExternalId propio. El bootstrap (el principal
-- de Ágora que puede asumir el rol) vive en la bóveda (vault_secret), nunca acá.

CREATE TABLE IF NOT EXISTS aws_connection (
  id               uuid PRIMARY KEY,
  org_id           uuid NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  name             text NOT NULL,
  region           text NOT NULL,
  role_arn         text NOT NULL,
  external_id      text NOT NULL,
  bootstrap_secret text NOT NULL,
  principal_arn    text,
  enabled          boolean NOT NULL DEFAULT true,
  services         jsonb NOT NULL DEFAULT '{}'::jsonb,
  allowlist        jsonb NOT NULL DEFAULT '{}'::jsonb,
  last_test        jsonb,
  created_by_type  text,
  created_by_id    uuid,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, name),
  UNIQUE (external_id)
);

-- Capacidades asignadas por la administración: qué servicios puede usar una sala
-- y, si la lista no está vacía, qué agentes de esa sala pueden dispararlos.
CREATE TABLE IF NOT EXISTS aws_room_grant (
  room_id         uuid NOT NULL REFERENCES room (id) ON DELETE CASCADE,
  connection_id   uuid NOT NULL REFERENCES aws_connection (id) ON DELETE CASCADE,
  services        text[] NOT NULL DEFAULT '{}',
  agent_ids       uuid[] NOT NULL DEFAULT '{}',
  updated_by_type text,
  updated_by_id   uuid,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (room_id, connection_id)
);

-- Una corrida del flujo de devolución sobre una simulación clínica. La clave
-- (sala, request_key) evita dos corridas por el mismo pedido.
CREATE TABLE IF NOT EXISTS aws_run (
  id              uuid PRIMARY KEY,
  org_id          uuid NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  room_id         uuid NOT NULL REFERENCES room (id) ON DELETE CASCADE,
  connection_id   uuid NOT NULL REFERENCES aws_connection (id) ON DELETE CASCADE,
  request_key     text NOT NULL,
  correlation_id  text NOT NULL,
  status          text NOT NULL DEFAULT 'queued',
  steps           jsonb NOT NULL DEFAULT '[]'::jsonb,
  result          jsonb,
  error           jsonb,
  created_by_type text,
  created_by_id   uuid,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (room_id, request_key)
);

-- Auditoría por llamada: actor, sala, operación, recurso lógico, latencia,
-- resultado y correlación. Sin payloads ni secretos.
CREATE TABLE IF NOT EXISTS aws_call_audit (
  id             uuid PRIMARY KEY,
  org_id         uuid NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  room_id        uuid REFERENCES room (id) ON DELETE SET NULL,
  run_id         uuid REFERENCES aws_run (id) ON DELETE SET NULL,
  connection_id  uuid,
  correlation_id text NOT NULL,
  actor_type     text NOT NULL,
  actor_id       uuid NOT NULL,
  service        text NOT NULL,
  operation      text NOT NULL,
  resource       text NOT NULL DEFAULT '',
  status         text NOT NULL,
  error_code     text,
  latency_ms     integer NOT NULL DEFAULT 0,
  created_at     timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS aws_run_room_created_idx ON aws_run (room_id, created_at DESC);
CREATE INDEX IF NOT EXISTS aws_call_audit_org_created_idx ON aws_call_audit (org_id, created_at DESC);
CREATE INDEX IF NOT EXISTS aws_call_audit_run_idx ON aws_call_audit (run_id, created_at);
