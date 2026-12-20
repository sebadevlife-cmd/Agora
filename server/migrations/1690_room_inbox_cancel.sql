-- Detener los procesos de una sala cancela también su bandeja pendiente.
ALTER TABLE agent_inbox DROP CONSTRAINT IF EXISTS agent_inbox_status_check;
ALTER TABLE agent_inbox ADD CONSTRAINT agent_inbox_status_check
  CHECK (status IN ('pending', 'claimed', 'done', 'failed', 'cancelled'));
