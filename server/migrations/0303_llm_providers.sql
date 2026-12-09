-- Conexiones a proveedores de modelos por organización, catálogo editable y ruteo.

CREATE TABLE llm_provider (
  id uuid PRIMARY KEY,
  org_id uuid NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  kind text NOT NULL,
  name text NOT NULL,
  base_url text,
  -- Nombre del secreto en la bóveda (vault_secret.name); nunca el valor.
  secret_name text,
  locality text NOT NULL CHECK (locality IN ('cloud', 'local', 'self_hosted')),
  enabled boolean NOT NULL DEFAULT true,
  options jsonb NOT NULL DEFAULT '{}'::jsonb,
  defaults jsonb NOT NULL DEFAULT '{}'::jsonb,
  discovered_models jsonb NOT NULL DEFAULT '[]'::jsonb,
  last_test jsonb,
  created_by_type text,
  created_by_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, name)
);

CREATE INDEX llm_provider_org ON llm_provider (org_id, kind);

-- Ajustes del catálogo por organización (capacidades, precios, modelos propios).
CREATE TABLE llm_model (
  org_id uuid NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  kind text NOT NULL,
  model_id text NOT NULL,
  name text,
  type text CHECK (type IN ('chat', 'embedding')),
  context_window integer,
  max_output integer,
  capabilities jsonb NOT NULL DEFAULT '{}'::jsonb,
  input_per_mtok numeric(12, 4),
  output_per_mtok numeric(12, 4),
  enabled boolean NOT NULL DEFAULT true,
  notes text NOT NULL DEFAULT '',
  updated_by_type text,
  updated_by_id uuid,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, kind, model_id)
);

CREATE TABLE llm_routing (
  org_id uuid PRIMARY KEY REFERENCES organization (id) ON DELETE CASCADE,
  config jsonb NOT NULL DEFAULT '{}'::jsonb,
  version integer NOT NULL DEFAULT 1,
  updated_by_type text,
  updated_by_id uuid,
  updated_at timestamptz NOT NULL DEFAULT now()
);
