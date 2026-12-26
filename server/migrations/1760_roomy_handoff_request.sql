-- Roomy -> Director: handoff con contrato estructurado y estado de vuelta.
-- Columnas opcionales para no romper filas viejas.

ALTER TABLE roomy_handoff
  ADD COLUMN IF NOT EXISTS request_id uuid,
  ADD COLUMN IF NOT EXISTS request jsonb,
  ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'received'
    CHECK (status IN ('received', 'running', 'done', 'approval', 'budget', 'error')),
  ADD COLUMN IF NOT EXISTS result_summary text NOT NULL DEFAULT '';

UPDATE roomy_handoff SET request_id = id WHERE request_id IS NULL;

CREATE INDEX IF NOT EXISTS roomy_handoff_request_idx ON roomy_handoff (to_room_id, request_id);
