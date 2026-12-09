-- Meet: quién dijo estar en la reunión permanente de cada sala. Con LiveKit la lista
-- sale del propio servidor de medios; con el proveedor de desarrollo, de esta tabla.

CREATE TABLE meet_presence (
  room_id         uuid NOT NULL REFERENCES room (id) ON DELETE CASCADE,
  principal_type  text NOT NULL CHECK (principal_type IN ('human', 'agent')),
  principal_id    uuid NOT NULL,
  joined_at       timestamptz NOT NULL DEFAULT now(),
  last_seen_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (room_id, principal_type, principal_id)
);
