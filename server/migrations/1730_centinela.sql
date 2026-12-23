-- Centinela de bloqueos: huella, causa, estado y pedido humano en los avisos;
-- pasadas, acciones auditadas, pedidos y configuración del centinela.
-- Ninguna tabla guarda valores de la bóveda: sólo nombres y metadatos.

ALTER TABLE alert ADD COLUMN IF NOT EXISTS fingerprint text;
ALTER TABLE alert ADD COLUMN IF NOT EXISTS occurrences integer NOT NULL DEFAULT 1;
ALTER TABLE alert ADD COLUMN IF NOT EXISTS last_seen_at timestamptz;
ALTER TABLE alert ADD COLUMN IF NOT EXISTS cause text;
ALTER TABLE alert ADD COLUMN IF NOT EXISTS state text NOT NULL DEFAULT 'abierto';
ALTER TABLE alert ADD COLUMN IF NOT EXISTS human_request jsonb;
ALTER TABLE alert ADD COLUMN IF NOT EXISTS assigned_to text;

UPDATE alert SET fingerprint = dedupe_key WHERE fingerprint IS NULL;
UPDATE alert SET last_seen_at = coalesce(last_seen_at, created_at) WHERE last_seen_at IS NULL;

CREATE INDEX IF NOT EXISTS alert_open_fingerprint_idx ON alert (org_id, fingerprint) WHERE status = 'open';

-- Una pasada del centinela por organización.
CREATE TABLE IF NOT EXISTS centinela_run (
  id              uuid PRIMARY KEY,
  org_id          uuid NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  mode            text NOT NULL CHECK (mode IN ('simulacion', 'real')),
  trigger         text NOT NULL DEFAULT 'manual',
  started_at      timestamptz NOT NULL DEFAULT now(),
  finished_at     timestamptz,
  alerts_seen     integer NOT NULL DEFAULT 0,
  actions         integer NOT NULL DEFAULT 0,
  actions_skipped integer NOT NULL DEFAULT 0,
  cost_usd        numeric(14, 6) NOT NULL DEFAULT 0,
  summary         jsonb NOT NULL DEFAULT '{}'::jsonb,
  error           text
);
CREATE INDEX IF NOT EXISTS centinela_run_org_idx ON centinela_run (org_id, started_at DESC);

-- Auditoría: qué vio, qué decidió y qué cambió. Antes/después sin secretos.
CREATE TABLE IF NOT EXISTS centinela_action (
  id          uuid PRIMARY KEY,
  run_id      uuid REFERENCES centinela_run (id) ON DELETE SET NULL,
  org_id      uuid NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  room_id     uuid,
  alert_id    uuid,
  cause       text,
  fingerprint text,
  decision    text NOT NULL,
  action      text NOT NULL,
  applied     boolean NOT NULL DEFAULT false,
  before      jsonb,
  after       jsonb,
  actor_type  text NOT NULL,
  actor_id    uuid,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS centinela_action_org_idx ON centinela_action (org_id, created_at DESC);
CREATE INDEX IF NOT EXISTS centinela_action_alert_idx ON centinela_action (alert_id);

-- Pedido corto a una persona: 1 a 3 campos o una decisión de sí/no.
CREATE TABLE IF NOT EXISTS centinela_request (
  id          uuid PRIMARY KEY,
  org_id      uuid NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  alert_id    uuid REFERENCES alert (id) ON DELETE CASCADE,
  room_id     uuid,
  target_type text NOT NULL DEFAULT 'human',
  target_id   uuid,
  question    text NOT NULL,
  fields      jsonb NOT NULL DEFAULT '[]'::jsonb,
  decision    boolean,
  status      text NOT NULL DEFAULT 'pendiente' CHECK (status IN ('pendiente', 'resuelto', 'vencido')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS centinela_request_alert_open ON centinela_request (alert_id) WHERE status = 'pendiente';

-- Configuración por organización. Arranca en simulación.
CREATE TABLE IF NOT EXISTS centinela_config (
  org_id               uuid PRIMARY KEY REFERENCES organization (id) ON DELETE CASCADE,
  mode                 text NOT NULL DEFAULT 'simulacion' CHECK (mode IN ('simulacion', 'real')),
  interval_hours       integer NOT NULL DEFAULT 4 CHECK (interval_hours BETWEEN 1 AND 24),
  max_actions          integer NOT NULL DEFAULT 15 CHECK (max_actions BETWEEN 1 AND 200),
  max_wakes            integer NOT NULL DEFAULT 5 CHECK (max_wakes BETWEEN 0 AND 100),
  daily_cost_limit_usd numeric(14, 6) NOT NULL DEFAULT 1 CHECK (daily_cost_limit_usd >= 0),
  updated_at           timestamptz NOT NULL DEFAULT now()
);
