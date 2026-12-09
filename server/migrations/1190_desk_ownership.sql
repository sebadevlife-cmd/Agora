-- Proyecto y tareas con responsable fijo. El chat no cambia al dueño.

CREATE TABLE desk_project (
  id                   uuid PRIMARY KEY,
  org_id               uuid NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  room_id              uuid NOT NULL REFERENCES room (id) ON DELETE CASCADE,
  title                text NOT NULL,
  coordinator_type     text NOT NULL CHECK (coordinator_type IN ('human', 'agent')),
  coordinator_id       uuid NOT NULL,
  status               text NOT NULL DEFAULT 'activo' CHECK (status IN ('activo', 'listo')),
  created_at           timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX desk_project_room_idx ON desk_project (room_id, created_at DESC);

CREATE TABLE desk_task (
  id            uuid PRIMARY KEY,
  project_id    uuid NOT NULL REFERENCES desk_project (id) ON DELETE CASCADE,
  room_id       uuid NOT NULL REFERENCES room (id) ON DELETE CASCADE,
  title         text NOT NULL,
  stem          text NOT NULL,
  status        text NOT NULL DEFAULT 'pendiente' CHECK (status IN ('pendiente', 'en curso', 'listo', 'bloqueado')),
  skill         text,
  owner_type    text CHECK (owner_type IN ('human', 'agent')),
  owner_id      uuid,
  sequence      integer NOT NULL DEFAULT 0,
  parent_id     uuid REFERENCES desk_task (id) ON DELETE SET NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, stem)
);

CREATE INDEX desk_task_owner_idx ON desk_task (room_id, owner_type, owner_id, sequence);
