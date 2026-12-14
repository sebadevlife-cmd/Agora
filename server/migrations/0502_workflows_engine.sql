-- Motor de flujos determinista. Las plantillas viven en código (registerWorkflowTemplate);
-- las personalizaciones de organización o sala se guardan como versiones nuevas sin
-- tocar la plantilla. Cada ejecución congela la definición que usó.

CREATE TABLE workflow_definition (
  id                    uuid PRIMARY KEY,
  org_id                uuid NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  room_id               uuid REFERENCES room (id) ON DELETE CASCADE,
  workflow_key          text NOT NULL,
  version               integer NOT NULL CHECK (version >= 1),
  definition            jsonb NOT NULL,
  base_template_version integer,
  active                boolean NOT NULL DEFAULT true,
  created_by_type       text NOT NULL CHECK (created_by_type IN ('human', 'agent')),
  created_by_id         uuid NOT NULL,
  created_at            timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX workflow_definition_org_version_key
  ON workflow_definition (org_id, workflow_key, version) WHERE room_id IS NULL;
CREATE UNIQUE INDEX workflow_definition_room_version_key
  ON workflow_definition (room_id, workflow_key, version) WHERE room_id IS NOT NULL;

CREATE TABLE workflow_run (
  id                  uuid PRIMARY KEY,
  org_id              uuid NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  room_id             uuid NOT NULL REFERENCES room (id) ON DELETE CASCADE,
  workflow_key        text NOT NULL,
  definition_source   text NOT NULL CHECK (definition_source IN ('template', 'org', 'room')),
  definition_version  integer NOT NULL,
  definition          jsonb NOT NULL,
  inputs              jsonb NOT NULL DEFAULT '{}'::jsonb,
  vars                jsonb NOT NULL DEFAULT '{}'::jsonb,
  status              text NOT NULL DEFAULT 'running'
                      CHECK (status IN ('running', 'waiting', 'succeeded', 'failed', 'cancelled')),
  idempotency_key     text,
  started_by_type     text NOT NULL CHECK (started_by_type IN ('human', 'agent')),
  started_by_id       uuid NOT NULL,
  error               jsonb,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  finished_at         timestamptz,
  UNIQUE (room_id, idempotency_key)
);
CREATE INDEX workflow_run_room_idx ON workflow_run (room_id, created_at DESC);

CREATE TABLE workflow_run_step (
  run_id       uuid NOT NULL REFERENCES workflow_run (id) ON DELETE CASCADE,
  step_id      text NOT NULL,
  parent_id    text,
  position     integer NOT NULL,
  type         text NOT NULL,
  name         text NOT NULL,
  status       text NOT NULL DEFAULT 'pending'
               CHECK (status IN ('pending', 'running', 'waiting', 'succeeded', 'failed', 'skipped', 'rejected')),
  attempt      integer NOT NULL DEFAULT 0,
  agent_id     uuid,
  approval_id  uuid,
  job_id       uuid,
  wake_at      timestamptz,
  input        jsonb,
  output       jsonb,
  error        jsonb,
  decided_by_type text CHECK (decided_by_type IN ('human', 'agent')),
  decided_by_id   uuid,
  started_at   timestamptz,
  finished_at  timestamptz,
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (run_id, step_id)
);
