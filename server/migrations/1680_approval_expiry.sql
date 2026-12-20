-- Las aprobaciones vencen a las 24 horas para no dejar trabajos frenados para siempre.
-- Las solicitudes viejas sin fecha toman como vencimiento su creación + 24 h.

ALTER TABLE tool_approval DROP CONSTRAINT tool_approval_status_check;
ALTER TABLE tool_approval ADD CONSTRAINT tool_approval_status_check
  CHECK (status IN ('pending', 'approved', 'rejected', 'expired'));

ALTER TABLE tool_approval ADD COLUMN expires_at timestamptz;
ALTER TABLE tool_approval ADD COLUMN escalated_at timestamptz;

UPDATE tool_approval SET expires_at = created_at + interval '24 hours' WHERE expires_at IS NULL;

ALTER TABLE tool_approval ALTER COLUMN expires_at SET DEFAULT now() + interval '24 hours';
ALTER TABLE tool_approval ALTER COLUMN expires_at SET NOT NULL;

CREATE INDEX tool_approval_expiry_idx ON tool_approval (status, expires_at);
