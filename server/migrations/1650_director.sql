-- Metadata is written only by trusted server paths, never decoded from chat text.
ALTER TABLE message ADD COLUMN IF NOT EXISTS direction jsonb;
ALTER TABLE room ADD COLUMN IF NOT EXISTS director_id uuid REFERENCES agent(id) ON DELETE SET NULL;
ALTER TABLE room ADD COLUMN IF NOT EXISTS max_cost numeric CHECK (max_cost >= 0);
CREATE INDEX IF NOT EXISTS message_director_request ON message(room_id, reply_to) WHERE direction->>'role'='director';

-- Small, masked, per-request receipts for parallel specialist jobs.
CREATE TABLE IF NOT EXISTS director_receipt (
  request_id uuid NOT NULL REFERENCES message(id) ON DELETE CASCADE,
  agent_id uuid NOT NULL REFERENCES agent(id) ON DELETE CASCADE,
  phase text NOT NULL CHECK (phase IN ('done','error','budget')),
  summary text NOT NULL,
  PRIMARY KEY(request_id, agent_id)
);
