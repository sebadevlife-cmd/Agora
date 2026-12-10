-- Despliegues de Ágora ejecutados por la tool ops.deploy.
-- Una fila por intento: el índice único evita dos despliegues del mismo commit
-- mientras uno está en curso o ya terminó bien. Los intentos fallidos se pueden repetir.

CREATE TABLE IF NOT EXISTS deploy_run (
  id                 uuid PRIMARY KEY,
  org_id             uuid NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  room_id            uuid NOT NULL REFERENCES room (id) ON DELETE CASCADE,
  job_id             uuid REFERENCES job (id) ON DELETE SET NULL,
  task_id            uuid REFERENCES desk_task (id) ON DELETE SET NULL,
  requested_by_type  text NOT NULL CHECK (requested_by_type IN ('human', 'agent')),
  requested_by_id    uuid NOT NULL,
  approved_by        uuid,
  host               text NOT NULL,
  code_path          text NOT NULL,
  branch             text,
  start_commit       text,
  target_commit      text NOT NULL,
  deployed_commit    text,
  status             text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'succeeded', 'failed')),
  migrations         text[] NOT NULL DEFAULT '{}',
  backup_path        text,
  health             text,
  detail             text NOT NULL DEFAULT '',
  created_at         timestamptz NOT NULL DEFAULT now(),
  finished_at        timestamptz
);

CREATE UNIQUE INDEX IF NOT EXISTS deploy_run_target_unique
  ON deploy_run (org_id, target_commit) WHERE status IN ('running', 'succeeded');
CREATE INDEX IF NOT EXISTS deploy_run_room_idx ON deploy_run (room_id, created_at DESC);
