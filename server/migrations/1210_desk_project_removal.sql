-- Acordamos qué mensaje de una persona ya se aplicó a la mesa, para no borrar dos veces.

CREATE TABLE desk_message_effect (
  message_id uuid PRIMARY KEY REFERENCES message (id) ON DELETE CASCADE,
  effect     text NOT NULL
);
