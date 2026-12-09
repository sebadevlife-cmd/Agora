-- Conversaciones del comunicador de WhatsApp. No se guarda el teléfono en claro.
CREATE TABLE whatsapp_message (
  id text PRIMARY KEY,
  org_id uuid NOT NULL,
  room_id uuid NOT NULL REFERENCES room (id) ON DELETE CASCADE,
  contact_key text NOT NULL,
  contact_label text NOT NULL,
  direction text NOT NULL CHECK (direction IN ('in', 'out')),
  agent_text text NOT NULL,
  redactions integer NOT NULL DEFAULT 0,
  status text NOT NULL CHECK (status IN ('received', 'sent')),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX whatsapp_message_room_idx ON whatsapp_message (room_id, created_at);
