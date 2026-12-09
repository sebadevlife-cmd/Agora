-- Configuración de agentes: perfil a nivel organización y ajustes por sala.
-- Cada campo nulo hereda de la capa anterior: plantilla -> perfil -> sala.

CREATE TABLE agent_profile (
  agent_id       uuid PRIMARY KEY REFERENCES agent (id) ON DELETE CASCADE,
  org_id         uuid NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  template_key   text,
  -- { systemPrompt?, model?, temperature?, knowledge?, memory?, toolIds?, methodology?, routing? }
  config         jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(config) = 'object'),
  updated_by_type text CHECK (updated_by_type IN ('human', 'agent')),
  updated_by_id   uuid,
  updated_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE room_agent_config (
  room_id         uuid NOT NULL REFERENCES room (id) ON DELETE CASCADE,
  agent_id        uuid NOT NULL REFERENCES agent (id) ON DELETE CASCADE,
  overrides       jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(overrides) = 'object'),
  version         integer NOT NULL DEFAULT 1,
  updated_by_type text NOT NULL CHECK (updated_by_type IN ('human', 'agent')),
  updated_by_id   uuid NOT NULL,
  updated_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (room_id, agent_id)
);

-- Cursor del disparador que convierte message.created en trabajos de agente.
-- floor: eventos anteriores al primer arranque (datos sembrados) nunca disparan respuestas.
CREATE TABLE agent_trigger_state (
  id           integer PRIMARY KEY CHECK (id = 1),
  cursor       bigint NOT NULL DEFAULT 0,
  floor        bigint NOT NULL DEFAULT 0,
  initialized  boolean NOT NULL DEFAULT false
);
INSERT INTO agent_trigger_state (id) VALUES (1);
