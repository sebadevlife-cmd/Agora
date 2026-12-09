-- Conversación de cada sala. seq da un orden total para paginar con cursor.

CREATE TABLE message (
  id                    uuid PRIMARY KEY,
  seq                   bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  room_id               uuid NOT NULL REFERENCES room (id) ON DELETE CASCADE,
  author_type           text NOT NULL CHECK (author_type IN ('human', 'agent')),
  author_id             uuid NOT NULL,
  text                  text NOT NULL DEFAULT '' CHECK (char_length(text) <= 12000),
  reply_to              uuid REFERENCES message (id) ON DELETE SET NULL,
  attachments           jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(attachments) = 'array'),
  artifact_revision_id  uuid REFERENCES artifact_revision (id) ON DELETE SET NULL,
  idempotency_key       text CHECK (char_length(idempotency_key) BETWEEN 1 AND 200),
  created_at            timestamptz NOT NULL DEFAULT now(),
  UNIQUE (room_id, idempotency_key)
);
CREATE INDEX message_room_seq_idx ON message (room_id, seq DESC);
