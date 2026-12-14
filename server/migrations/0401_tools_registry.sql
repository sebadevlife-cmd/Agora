-- Herramientas: habilitación por sala, solicitudes de aprobación y auditoría.
-- Las definiciones viven en código (registerTool); acá sólo el estado por sala.

CREATE TABLE room_tool_setting (
  room_id            uuid NOT NULL REFERENCES room (id) ON DELETE CASCADE,
  tool_id            text NOT NULL,
  enabled            boolean,
  requires_approval  boolean,
  config             jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(config) = 'object'),
  updated_by_type    text NOT NULL CHECK (updated_by_type IN ('human', 'agent')),
  updated_by_id      uuid NOT NULL,
  updated_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (room_id, tool_id)
);

CREATE TABLE tool_approval (
  id                uuid PRIMARY KEY,
  org_id            uuid NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  room_id           uuid NOT NULL REFERENCES room (id) ON DELETE CASCADE,
  tool_id           text NOT NULL,
  requested_by_type text NOT NULL CHECK (requested_by_type IN ('human', 'agent')),
  requested_by_id   uuid NOT NULL,
  args              jsonb NOT NULL,
  args_hash         text NOT NULL,
  job_id            uuid NOT NULL,
  step_key          text NOT NULL,
  status            text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  reason            text NOT NULL DEFAULT '',
  decided_by_type   text CHECK (decided_by_type IN ('human', 'agent')),
  decided_by_id     uuid,
  decided_at        timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (job_id, step_key)
);
CREATE INDEX tool_approval_room_idx ON tool_approval (room_id, status, created_at DESC);

CREATE TABLE tool_audit (
  id           uuid PRIMARY KEY,
  org_id       uuid NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  room_id      uuid REFERENCES room (id) ON DELETE CASCADE,
  actor_type   text NOT NULL CHECK (actor_type IN ('human', 'agent')),
  actor_id     uuid NOT NULL,
  tool_id      text NOT NULL,
  artifact_id  uuid,
  revision_id  uuid,
  args_hash    text NOT NULL,
  status       text NOT NULL CHECK (status IN ('ok', 'error', 'denied', 'pending_approval', 'rejected')),
  error_code   text,
  job_id       uuid,
  step_key     text,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX tool_audit_room_idx ON tool_audit (room_id, created_at DESC);
