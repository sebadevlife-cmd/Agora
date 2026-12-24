-- Panel de mando por sala: widgets configurables desde la UI y desde el chat
-- (tool room.panel). Los datos de cada widget se calculan en vivo; acá sólo se
-- guarda la configuración del tablero y la lista ordenada de widgets.

CREATE TABLE IF NOT EXISTS room_panel (
  room_id          uuid PRIMARY KEY REFERENCES room (id) ON DELETE CASCADE,
  org_id           uuid NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  pack             text NOT NULL DEFAULT '',
  enabled          boolean NOT NULL DEFAULT true,
  hover_preview    boolean NOT NULL DEFAULT true,
  updated_by_type  text CHECK (updated_by_type IN ('human', 'agent')),
  updated_by_id    uuid,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS room_panel_widget (
  id          uuid PRIMARY KEY,
  org_id      uuid NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  room_id     uuid NOT NULL REFERENCES room (id) ON DELETE CASCADE,
  kind        text NOT NULL CHECK (kind ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$'),
  title       text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 80),
  size        text NOT NULL DEFAULT 'md' CHECK (size IN ('sm', 'md', 'lg')),
  position    integer NOT NULL DEFAULT 0,
  config      jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(config) = 'object'),
  source      text NOT NULL DEFAULT 'template' CHECK (source IN ('template', 'human', 'agent')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (room_id, kind)
);

CREATE INDEX IF NOT EXISTS room_panel_widget_room_pos
  ON room_panel_widget (room_id, position, created_at);
