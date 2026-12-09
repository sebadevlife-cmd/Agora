-- Outbox transaccional: toda escritura visible en la interfaz inserta su evento en la
-- misma transacción. id es el cursor SSE (Last-Event-ID).

CREATE TABLE event_outbox (
  id          bigserial PRIMARY KEY,
  org_id      uuid NOT NULL,
  room_id     uuid,
  type        text NOT NULL,
  payload     jsonb NOT NULL,
  actor_type  text CHECK (actor_type IN ('human', 'agent', 'system')),
  actor_id    uuid,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX event_outbox_room_idx ON event_outbox (room_id, id);
CREATE INDEX event_outbox_created_idx ON event_outbox (created_at);

-- Marca de agua de la poda: un cursor menor que pruned_through ya no se puede reanudar
-- y recibe una instantánea.
CREATE TABLE event_outbox_state (
  singleton       boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  pruned_through  bigint NOT NULL DEFAULT 0
);
INSERT INTO event_outbox_state DEFAULT VALUES;
