-- Servidores SSH de la organización (registro propio de las tools ssh.*).
-- La clave privada NO se guarda acá: cada fila apunta al nombre de un secreto
-- de la bóveda (secret_name). known_hosts guarda la huella pública del host.

CREATE TABLE IF NOT EXISTS ssh_host (
  id              text NOT NULL CHECK (id ~ '^[a-z0-9][a-z0-9-]{0,39}$'),
  org_id          uuid NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  label           text NOT NULL DEFAULT '' CHECK (char_length(label) <= 120),
  address         text NOT NULL CHECK (address ~ '^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$'),
  port            integer NOT NULL DEFAULT 22 CHECK (port BETWEEN 1 AND 65535),
  username        text NOT NULL CHECK (username ~ '^[a-z_][a-z0-9_.-]{0,31}$'),
  secret_name     text NOT NULL CHECK (secret_name ~ '^ssh\.[a-z0-9][a-z0-9_.-]{0,58}$'),
  known_hosts     text NOT NULL CHECK (char_length(known_hosts) BETWEEN 1 AND 4000),
  enabled         boolean NOT NULL DEFAULT true,
  created_by_type text NOT NULL CHECK (created_by_type IN ('human', 'agent')),
  created_by_id   uuid NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id)
);
