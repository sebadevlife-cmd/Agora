-- Avisos: todo lo que necesita atención de una persona (aprobaciones aparte, que siguen en tool_approval).
-- Y el ciclo de vida de la tarea: cuándo cambió de verdad, por qué está bloqueada y cuántas vueltas lleva sin avanzar.

ALTER TABLE desk_task ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE desk_task ADD COLUMN IF NOT EXISTS block_kind text;
ALTER TABLE desk_task ADD COLUMN IF NOT EXISTS block_reason text NOT NULL DEFAULT '';
ALTER TABLE desk_task ADD COLUMN IF NOT EXISTS idle_turns integer NOT NULL DEFAULT 0;

-- updated_at sólo se mueve con un cambio real (estado, texto, dueño o proyecto), no con el contador de vueltas.
-- Al cambiar de estado se reinicia el contador, y al salir de «bloqueado» se borra el motivo.
CREATE OR REPLACE FUNCTION desk_task_touch() RETURNS trigger AS $$
BEGIN
  NEW.updated_at := now();
  IF OLD.status IS DISTINCT FROM NEW.status THEN
    NEW.idle_turns := 0;
    IF NEW.status <> 'bloqueado' THEN
      NEW.block_kind := NULL;
      NEW.block_reason := '';
    END IF;
  END IF;
  RETURN NEW;
END
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS desk_task_touch ON desk_task;
CREATE TRIGGER desk_task_touch BEFORE UPDATE ON desk_task
  FOR EACH ROW
  WHEN (OLD.status IS DISTINCT FROM NEW.status
     OR OLD.title IS DISTINCT FROM NEW.title
     OR OLD.details IS DISTINCT FROM NEW.details
     OR OLD.owner_id IS DISTINCT FROM NEW.owner_id
     OR OLD.project_id IS DISTINCT FROM NEW.project_id)
  EXECUTE FUNCTION desk_task_touch();

CREATE TABLE IF NOT EXISTS alert (
  id               uuid PRIMARY KEY,
  org_id           uuid NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  room_id          uuid NOT NULL REFERENCES room (id) ON DELETE CASCADE,
  kind             text NOT NULL CHECK (kind IN ('missing_means', 'stuck', 'review', 'denied', 'project_done')),
  severity         text NOT NULL DEFAULT 'action' CHECK (severity IN ('action', 'info')),
  task_id          uuid REFERENCES desk_task (id) ON DELETE SET NULL,
  project_id       uuid REFERENCES desk_project (id) ON DELETE SET NULL,
  agent_id         uuid,
  title            text NOT NULL,
  reason           text NOT NULL DEFAULT '',
  needed           text NOT NULL DEFAULT '',
  means            text,
  status           text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'dismissed')),
  dedupe_key       text NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  notified_at      timestamptz,
  reminded_at      timestamptz,
  resolved_at      timestamptz,
  resolved_by_type text,
  resolved_by_id   uuid
);

CREATE UNIQUE INDEX IF NOT EXISTS alert_open_dedupe ON alert (org_id, dedupe_key) WHERE status = 'open';
CREATE INDEX IF NOT EXISTS alert_room_idx ON alert (room_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS alert_org_open_idx ON alert (org_id, status, created_at DESC);
