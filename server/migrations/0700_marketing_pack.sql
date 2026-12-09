-- Pack Marketing & Growth: tipos de pieza, idempotencia de webhooks entrantes y
-- nombres sensibles que se seudonimizan antes de enviar contexto a modelos externos.

INSERT INTO artifact_type (key, label) VALUES
  ('campaign_brief', 'Brief de campaña'),
  ('creative', 'Creatividad'),
  ('content_calendar', 'Calendario de contenidos'),
  ('sprint_board', 'Tablero de sprint'),
  ('ad_set_plan', 'Plan de anuncios'),
  ('reel_script', 'Guion de reel'),
  ('call_campaign', 'Campaña de llamadas'),
  ('kpi_report', 'Informe de KPIs')
ON CONFLICT (key) DO NOTHING;

-- Un evento por proveedor e id del proveedor: el reintento de un webhook no duplica nada.
-- No se guarda el cuerpo (puede traer datos personales): sólo su hash y lo que generó.
CREATE TABLE marketing_webhook_event (
  id            uuid PRIMARY KEY,
  org_id        uuid NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  room_id       uuid NOT NULL REFERENCES room (id) ON DELETE CASCADE,
  provider      text NOT NULL CHECK (provider IN ('typeform', 'whatsapp', 'retell', 'n8n')),
  event_id      text NOT NULL CHECK (char_length(event_id) BETWEEN 1 AND 200),
  event_type    text NOT NULL DEFAULT '',
  status        text NOT NULL CHECK (status IN ('processed', 'ignored')),
  payload_hash  text NOT NULL,
  message_id    uuid,
  run_id        uuid,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (room_id, provider, event_id)
);
CREATE INDEX marketing_webhook_event_room_idx ON marketing_webhook_event (room_id, created_at DESC);

-- Nombres de contactos (CRM, formularios, WhatsApp) que entraron a la sala. El runtime de
-- agentes los recibe como sensitiveNames y los reemplaza por ⟦NOMBRE_n⟧ antes de un modelo externo.
CREATE TABLE marketing_sensitive_name (
  room_id     uuid NOT NULL REFERENCES room (id) ON DELETE CASCADE,
  name        text NOT NULL CHECK (char_length(name) BETWEEN 3 AND 120),
  source      text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (room_id, name)
);
