-- Salas: departamentos permanentes y proyectos creados por usuarios.

CREATE TABLE room (
  id               uuid PRIMARY KEY,
  org_id           uuid NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  space_id         uuid NOT NULL REFERENCES space (id) ON DELETE CASCADE,
  slug             text NOT NULL,
  kind             text NOT NULL CHECK (kind IN ('department', 'project')),
  name             text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  icon             text NOT NULL DEFAULT 'folder',
  description      text NOT NULL DEFAULT '' CHECK (char_length(description) <= 500),
  created_by_type  text NOT NULL CHECK (created_by_type IN ('human', 'agent')),
  created_by_id    uuid NOT NULL,
  archived_at      timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (space_id, slug)
);
CREATE INDEX room_org_idx ON room (org_id);

-- Membresía polimórfica: principal_type + principal_id apunta a app_user o agent
-- (la integridad la valida el servicio). Un agente puede ser "agent" o "viewer".
CREATE TABLE room_membership (
  room_id         uuid NOT NULL REFERENCES room (id) ON DELETE CASCADE,
  principal_type  text NOT NULL CHECK (principal_type IN ('human', 'agent')),
  principal_id    uuid NOT NULL,
  role            text NOT NULL CHECK (role IN ('owner', 'editor', 'viewer', 'agent')),
  added_by_type   text CHECK (added_by_type IN ('human', 'agent')),
  added_by_id     uuid,
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (room_id, principal_type, principal_id),
  CHECK (principal_type = 'agent' OR role <> 'agent'),
  CHECK (principal_type = 'human' OR role IN ('agent', 'viewer'))
);
CREATE INDEX room_membership_principal_idx ON room_membership (principal_type, principal_id);
