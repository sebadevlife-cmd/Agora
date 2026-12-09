-- Núcleo multi-tenant: organización, espacio de trabajo, personas y agentes.

CREATE TABLE organization (
  id          uuid PRIMARY KEY,
  slug        text NOT NULL UNIQUE,
  name        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- El espacio es el tenant visible en la interfaz (por ejemplo, "Estudio Norte").
CREATE TABLE space (
  id          uuid PRIMARY KEY,
  org_id      uuid NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  slug        text NOT NULL,
  name        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, slug)
);

-- Persona (principal "human"). "user" es palabra reservada en Postgres.
CREATE TABLE app_user (
  id             uuid PRIMARY KEY,
  org_id         uuid NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  email          text NOT NULL,
  name           text NOT NULL,
  title          text NOT NULL DEFAULT '',
  initials       text NOT NULL DEFAULT '',
  avatar_color   text NOT NULL DEFAULT '#DAC9B8',
  org_role       text NOT NULL DEFAULT 'member' CHECK (org_role IN ('admin', 'member')),
  password_hash  text,
  disabled_at    timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX app_user_email_key ON app_user (lower(email));
CREATE INDEX app_user_org_idx ON app_user (org_id);

-- Agente especialista (principal "agent"), siempre dentro de una organización.
-- Prompt, base de conocimiento y herramientas llegan en migraciones de otros módulos.
CREATE TABLE agent (
  id            uuid PRIMARY KEY,
  org_id        uuid NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  slug          text NOT NULL,
  name          text NOT NULL,
  role          text NOT NULL DEFAULT '',
  department    text,
  initials      text NOT NULL DEFAULT '',
  avatar_color  text NOT NULL DEFAULT '#D7DEF6',
  archived_at   timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, slug)
);
