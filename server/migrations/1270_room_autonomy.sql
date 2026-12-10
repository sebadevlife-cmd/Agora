-- Estado de siempre activo por sala: pausa manual y nivel de autonomía.
-- Los leen el pulso de always-on, el vigilante de CI y el runtime de agentes.

ALTER TABLE room
  ADD COLUMN IF NOT EXISTS always_on_paused boolean NOT NULL DEFAULT false;

ALTER TABLE room
  ADD COLUMN IF NOT EXISTS autonomy_level text NOT NULL DEFAULT 'autonomous'
    CHECK (autonomy_level IN ('supervised', 'semi', 'autonomous'));
