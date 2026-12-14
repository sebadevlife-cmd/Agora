-- Google Drive en modo VINCULADO: una sala vincula carpetas, archivos o unidades compartidas.
-- Ágora guarda metadata e índice de texto; el Drive nativo de la sala sigue siendo la fuente de verdad.

CREATE TABLE google_link (
  id               uuid PRIMARY KEY,
  org_id           uuid NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  room_id          uuid NOT NULL REFERENCES room (id) ON DELETE CASCADE,
  connection_id    uuid NOT NULL REFERENCES google_connection (id) ON DELETE CASCADE,
  -- Persona con cuyos permisos se lista e indexa (dueña de la conexión o impersonada por la cuenta de servicio).
  acting_user_id   uuid NOT NULL REFERENCES app_user (id) ON DELETE CASCADE,
  kind             text NOT NULL CHECK (kind IN ('folder', 'file', 'shared_drive')),
  google_id        text NOT NULL CHECK (char_length(google_id) BETWEEN 1 AND 200),
  name             text NOT NULL DEFAULT '',
  mime             text NOT NULL DEFAULT '',
  web_view_link    text,
  status           text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'syncing', 'ready', 'error', 'disconnected')),
  last_error       text,
  item_count       integer NOT NULL DEFAULT 0,
  last_synced_at   timestamptz,
  created_by_type  text NOT NULL CHECK (created_by_type IN ('human', 'agent')),
  created_by_id    uuid NOT NULL,
  deleted_at       timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX google_link_room_target_idx ON google_link (room_id, google_id) WHERE deleted_at IS NULL;
CREATE INDEX google_link_connection_idx ON google_link (connection_id) WHERE deleted_at IS NULL;

-- Archivos (y subcarpetas) alcanzados por un vínculo.
CREATE TABLE google_item (
  id               uuid PRIMARY KEY,
  link_id          uuid NOT NULL REFERENCES google_link (id) ON DELETE CASCADE,
  room_id          uuid NOT NULL REFERENCES room (id) ON DELETE CASCADE,
  google_file_id   text NOT NULL,
  name             text NOT NULL,
  mime             text NOT NULL,
  parents          text[] NOT NULL DEFAULT '{}',
  revision_id      text NOT NULL DEFAULT '',
  modified_at      timestamptz,
  web_view_link    text,
  size             bigint,
  index_status     text NOT NULL DEFAULT 'pending'
                   CHECK (index_status IN ('pending', 'indexed', 'folder', 'unsupported', 'too_large', 'error')),
  index_error      text,
  chunk_count      integer NOT NULL DEFAULT 0,
  indexed_at       timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (link_id, google_file_id)
);
CREATE INDEX google_item_file_idx ON google_item (google_file_id);
CREATE INDEX google_item_room_idx ON google_item (room_id);

-- Fragmentos indexados: cada uno con documento, revisión, ancla (sección, hoja, diapositiva o página) y enlace.
CREATE TABLE google_chunk (
  id               uuid PRIMARY KEY,
  item_id          uuid NOT NULL REFERENCES google_item (id) ON DELETE CASCADE,
  room_id          uuid NOT NULL REFERENCES room (id) ON DELETE CASCADE,
  google_file_id   text NOT NULL,
  revision_id      text NOT NULL DEFAULT '',
  position         integer NOT NULL,
  anchor           jsonb NOT NULL DEFAULT '{}'::jsonb,
  anchor_label     text NOT NULL DEFAULT '',
  web_view_link    text,
  content          text NOT NULL,
  tsv              tsvector NOT NULL,
  UNIQUE (item_id, position)
);
CREATE INDEX google_chunk_room_idx ON google_chunk (room_id);
CREATE INDEX google_chunk_tsv_idx ON google_chunk USING gin (tsv);

-- Cursor de la Changes API por conexión y persona (pageToken) y canal de notificaciones push.
CREATE TABLE google_sync_state (
  connection_id    uuid NOT NULL REFERENCES google_connection (id) ON DELETE CASCADE,
  acting_user_id   uuid NOT NULL REFERENCES app_user (id) ON DELETE CASCADE,
  page_token       text NOT NULL,
  channel_id       uuid,
  channel_token_hash text,
  channel_resource_id text,
  channel_expires_at timestamptz,
  last_polled_at   timestamptz,
  updated_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (connection_id, acting_user_id)
);
CREATE UNIQUE INDEX google_sync_state_channel_idx ON google_sync_state (channel_id) WHERE channel_id IS NOT NULL;
