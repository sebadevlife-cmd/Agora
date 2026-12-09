-- Uso y costo de modelos por llamada, y presupuestos por organización / sala / agente.

CREATE TABLE llm_usage (
  id uuid PRIMARY KEY,
  org_id uuid NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  room_id uuid REFERENCES room (id) ON DELETE SET NULL,
  agent_id uuid REFERENCES agent (id) ON DELETE SET NULL,
  -- Sin FK: la tabla job se crea después (0501).
  job_id uuid,
  provider_id text NOT NULL,
  provider_kind text NOT NULL,
  provider_name text NOT NULL,
  locality text NOT NULL,
  model text NOT NULL,
  task_type text,
  operation text NOT NULL DEFAULT 'chat' CHECK (operation IN ('chat', 'embed')),
  status text NOT NULL CHECK (status IN ('ok', 'error')),
  error_kind text,
  input_tokens integer NOT NULL DEFAULT 0,
  output_tokens integer NOT NULL DEFAULT 0,
  latency_ms integer NOT NULL DEFAULT 0,
  cost_usd numeric(14, 6) NOT NULL DEFAULT 0,
  fallback_index integer NOT NULL DEFAULT 0,
  pseudonymized boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX llm_usage_org_created ON llm_usage (org_id, created_at);
CREATE INDEX llm_usage_room_created ON llm_usage (room_id, created_at) WHERE room_id IS NOT NULL;
CREATE INDEX llm_usage_agent_created ON llm_usage (agent_id, created_at) WHERE agent_id IS NOT NULL;

CREATE TABLE llm_budget (
  id uuid PRIMARY KEY,
  org_id uuid NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  scope text NOT NULL CHECK (scope IN ('org', 'room', 'agent')),
  scope_id uuid,
  period text NOT NULL CHECK (period IN ('day', 'month', 'total')),
  soft_limit_usd numeric(14, 4),
  hard_limit_usd numeric(14, 4),
  hard_action text NOT NULL DEFAULT 'fallback_local' CHECK (hard_action IN ('fallback_local', 'block')),
  enabled boolean NOT NULL DEFAULT true,
  warned_soft_period text,
  warned_hard_period text,
  created_by_type text,
  created_by_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((scope = 'org') = (scope_id IS NULL))
);

CREATE UNIQUE INDEX llm_budget_scope ON llm_budget (org_id, scope, coalesce(scope_id, '00000000-0000-0000-0000-000000000000'::uuid), period);
