-- Lista de leads para reactivar por WhatsApp. El mensaje sale al teléfono; aquí queda el estado.
CREATE TABLE whatsapp_lead (
  id text PRIMARY KEY,
  org_id uuid NOT NULL,
  room_id uuid NOT NULL REFERENCES room (id) ON DELETE CASCADE,
  phone text NOT NULL,
  name text NOT NULL DEFAULT '',
  course text NOT NULL DEFAULT '',
  message text NOT NULL,
  status text NOT NULL CHECK (status IN ('pending', 'sent', 'failed')),
  detail text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz
);

CREATE INDEX whatsapp_lead_room_idx ON whatsapp_lead (room_id, created_at DESC);
CREATE INDEX whatsapp_lead_pending_idx ON whatsapp_lead (created_at) WHERE status = 'pending';
