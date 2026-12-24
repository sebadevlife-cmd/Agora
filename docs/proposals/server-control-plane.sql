-- =============================================================================
-- PROPUESTA — NO APLICADA.
-- Destino al aprobarse: server/migrations/1750_server_control_plane.sql
-- Depende de: 0001_core_tenancy.sql (organization), 1310_ssh_hosts.sql (ssh_host)
-- Los ids uuid los genera la app con newId(), igual que el resto de las tablas.
-- El runner (lib/migrate.ts) ya envuelve cada archivo en una transacción.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. ssh_host: estado de conectividad y monitoreo (sin credenciales)
-- -----------------------------------------------------------------------------
ALTER TABLE ssh_host
  ADD COLUMN IF NOT EXISTS monitoring_enabled  boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS connectivity       text NOT NULL DEFAULT 'unknown'
    CHECK (connectivity IN ('unknown','online','unreachable','auth_error','host_key_mismatch','disabled')),
  ADD COLUMN IF NOT EXISTS last_seen_at        timestamptz,
  ADD COLUMN IF NOT EXISTS last_checked_at     timestamptz,
  ADD COLUMN IF NOT EXISTS last_latency_ms     integer CHECK (last_latency_ms IS NULL OR last_latency_ms >= 0),
  ADD COLUMN IF NOT EXISTS last_error_code     text,
  ADD COLUMN IF NOT EXISTS last_error_at       timestamptz;

-- -----------------------------------------------------------------------------
-- 2. Configuración por host (reemplaza constantes de sec-monitor.sh)
--    probes: rutas de backup, unidad/fuente de logs, cómo consultar PostgreSQL,
--            rutas persistentes críticas, contenedor de Traefik, etc.
--    thresholds / whitelists: overrides sobre alert_rules y listas blancas.
--    schedule: expresiones cron de 5 campos por grupo (validadas por cron.ts).
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS server_monitor_config (
  org_id            uuid NOT NULL,
  host_id           text NOT NULL,
  timezone          text NOT NULL DEFAULT 'Europe/Madrid'
                    CHECK (timezone ~ '^[A-Za-z0-9_+./-]{1,64}$'),
  schedule          jsonb NOT NULL DEFAULT
                    '{"health":"*/5 * * * *","network":"0 * * * *","audit":"0 6 * * *"}'::jsonb,
  probes            jsonb NOT NULL DEFAULT '{}'::jsonb,
  thresholds        jsonb NOT NULL DEFAULT '{}'::jsonb,
  whitelists        jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_by_type   text CHECK (updated_by_type IN ('human','agent')),
  updated_by_id     uuid,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, host_id),
  FOREIGN KEY (org_id, host_id) REFERENCES ssh_host (org_id, id) ON DELETE CASCADE
);

-- -----------------------------------------------------------------------------
-- 3. Reglas de alerta (semilla por organización + override por host)
--    host_id NULL = aplica a todos los hosts de la org.
--    precedencia: regla de host > regla de org > override server_monitor_config.thresholds.
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS alert_rules (
  id                    uuid PRIMARY KEY,
  org_id                uuid NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  host_id               text,
  rule_key              text NOT NULL CHECK (rule_key ~ '^[a-z][a-z0-9_]{1,60}$'),
  title                 text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 160),
  category              text NOT NULL CHECK (category IN
                        ('performance','malware','container','integrity','web','database',
                         'network','bruteforce','exposure','identity','backup','availability')),
  check_group           text NOT NULL CHECK (check_group IN ('health','network','audit')),
  metric                text NOT NULL CHECK (metric ~ '^[a-z][a-z0-9_.]{1,80}$'),
  comparator            text NOT NULL CHECK (comparator IN ('gt','gte','lt','lte','eq','neq','exists','matches')),
  threshold             numeric,
  window_seconds        integer NOT NULL DEFAULT 300 CHECK (window_seconds BETWEEN 60 AND 604800),
  severity              text NOT NULL CHECK (severity IN ('info','low','medium','high','critical')),
  cooldown_seconds      integer NOT NULL DEFAULT 3600 CHECK (cooldown_seconds >= 0),
  remind_after_seconds  integer NOT NULL DEFAULT 21600 CHECK (remind_after_seconds >= 0),
  escalate_on_worsen    boolean NOT NULL DEFAULT true,
  worsen_delta          numeric,
  channels              text[] NOT NULL DEFAULT ARRAY['in_app']::text[]
                        CHECK (channels <@ ARRAY['in_app','webhook','email']::text[]),
  params                jsonb NOT NULL DEFAULT '{}'::jsonb,
  enabled               boolean NOT NULL DEFAULT true,
  created_by_type       text CHECK (created_by_type IN ('human','agent')),
  created_by_id         uuid,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (org_id, host_id) REFERENCES ssh_host (org_id, id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS alert_rules_org_default_uq
  ON alert_rules (org_id, rule_key) WHERE host_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS alert_rules_org_host_uq
  ON alert_rules (org_id, host_id, rule_key) WHERE host_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS alert_rules_org_group_idx
  ON alert_rules (org_id, check_group) WHERE enabled;

-- -----------------------------------------------------------------------------
-- 4. Ejecuciones de chequeo (auditoría + cola con lease, sin depender de Redis)
--    schedule_slot = inicio de la ventana (5m / 1h / 06:00 local) para idempotencia.
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS server_check_runs (
  id              uuid PRIMARY KEY,
  org_id          uuid NOT NULL,
  host_id         text NOT NULL,
  check_group     text NOT NULL CHECK (check_group IN ('health','network','audit','forensic')),
  triggered_by    text NOT NULL CHECK (triggered_by IN ('schedule','manual','incident','agent')),
  actor_type      text CHECK (actor_type IN ('system','human','agent')),
  actor_id        uuid,
  schedule_slot   timestamptz,
  status          text NOT NULL DEFAULT 'queued'
                  CHECK (status IN ('queued','running','ok','partial','failed','timeout','skipped')),
  connectivity    text CHECK (connectivity IN ('online','unreachable','auth_error','host_key_mismatch','unknown')),
  attempts        integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts    integer NOT NULL DEFAULT 2 CHECK (max_attempts BETWEEN 1 AND 5),
  locked_by       text,
  locked_until    timestamptz,
  started_at      timestamptz,
  finished_at     timestamptz,
  duration_ms     integer CHECK (duration_ms IS NULL OR duration_ms >= 0),
  error_code      text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (org_id, host_id) REFERENCES ssh_host (org_id, id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS server_check_runs_slot_uq
  ON server_check_runs (org_id, host_id, check_group, schedule_slot)
  WHERE schedule_slot IS NOT NULL;
CREATE INDEX IF NOT EXISTS server_check_runs_claim_idx
  ON server_check_runs (status, schedule_slot) WHERE status = 'queued';
CREATE INDEX IF NOT EXISTS server_check_runs_host_idx
  ON server_check_runs (org_id, host_id, created_at DESC);

-- -----------------------------------------------------------------------------
-- 5. Auditoría de cada comando SSH ejecutado por el collector
--    command_text es la plantilla ya renderizada por código (nunca input del modelo).
--    output_preview se guarda tachado (redactSshSecrets) y recortado a 4000 chars.
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS server_command_audit (
  id               bigserial PRIMARY KEY,
  org_id           uuid NOT NULL,
  host_id          text NOT NULL,
  run_id           uuid REFERENCES server_check_runs (id) ON DELETE CASCADE,
  command_key      text NOT NULL CHECK (command_key ~ '^[a-z][a-z0-9_.]{1,80}$'),
  command_text     text NOT NULL CHECK (char_length(command_text) <= 4000),
  template_hash    text NOT NULL CHECK (template_hash ~ '^[a-f0-9]{64}$'),
  params           jsonb NOT NULL DEFAULT '{}'::jsonb,
  exit_code        integer,
  duration_ms      integer CHECK (duration_ms IS NULL OR duration_ms >= 0),
  output_bytes     integer CHECK (output_bytes IS NULL OR output_bytes >= 0),
  output_sha256    text CHECK (output_sha256 IS NULL OR output_sha256 ~ '^[a-f0-9]{64}$'),
  output_preview   text NOT NULL DEFAULT '' CHECK (char_length(output_preview) <= 4000),
  created_at       timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (org_id, host_id) REFERENCES ssh_host (org_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS server_command_audit_host_idx
  ON server_command_audit (org_id, host_id, created_at DESC);
CREATE INDEX IF NOT EXISTS server_command_audit_run_idx
  ON server_command_audit (run_id);

-- -----------------------------------------------------------------------------
-- 6. Snapshots de métricas (histórico; retención 30 días para 5m, 180 para 1h/24h)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS server_health_snapshots (
  id               bigserial PRIMARY KEY,
  org_id           uuid NOT NULL,
  host_id          text NOT NULL,
  run_id           uuid REFERENCES server_check_runs (id) ON DELETE SET NULL,
  check_group      text NOT NULL CHECK (check_group IN ('health','network','audit')),
  captured_at      timestamptz NOT NULL DEFAULT now(),
  status           text NOT NULL CHECK (status IN ('ok','warn','critical','error')),
  metrics          jsonb NOT NULL DEFAULT '{}'::jsonb,
  findings_created integer NOT NULL DEFAULT 0 CHECK (findings_created >= 0),
  duration_ms      integer,
  collector_version text NOT NULL DEFAULT '1',
  FOREIGN KEY (org_id, host_id) REFERENCES ssh_host (org_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS server_health_snapshots_host_idx
  ON server_health_snapshots (org_id, host_id, check_group, captured_at DESC);
CREATE INDEX IF NOT EXISTS server_health_snapshots_time_idx
  ON server_health_snapshots (captured_at);

-- -----------------------------------------------------------------------------
-- 7. Hallazgos (una fila activa por host+dedupe_key; ciclo de vida y cooldown)
--    dedupe_key ejemplo: "disk_used_pct:/var" | "malware_process:xmrig" | "db_port_exposed:5432"
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS security_findings (
  id                 uuid PRIMARY KEY,
  org_id             uuid NOT NULL,
  host_id            text NOT NULL,
  rule_key           text NOT NULL CHECK (rule_key ~ '^[a-z][a-z0-9_]{1,60}$'),
  dedupe_key         text NOT NULL CHECK (char_length(dedupe_key) BETWEEN 1 AND 200),
  category           text NOT NULL CHECK (category IN
                     ('performance','malware','container','integrity','web','database',
                      'network','bruteforce','exposure','identity','backup','availability')),
  severity           text NOT NULL CHECK (severity IN ('info','low','medium','high','critical')),
  status             text NOT NULL DEFAULT 'open'
                     CHECK (status IN ('open','acknowledged','resolved','suppressed')),
  title              text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 200),
  summary            text NOT NULL DEFAULT '' CHECK (char_length(summary) <= 2000),
  resource           text NOT NULL DEFAULT '' CHECK (char_length(resource) <= 200),
  metric             text,
  metric_value       numeric,
  threshold          numeric,
  evidence           jsonb NOT NULL DEFAULT '{}'::jsonb,
  first_seen_at      timestamptz NOT NULL DEFAULT now(),
  last_seen_at       timestamptz NOT NULL DEFAULT now(),
  last_run_id        uuid REFERENCES server_check_runs (id) ON DELETE SET NULL,
  occurrence_count   integer NOT NULL DEFAULT 1 CHECK (occurrence_count >= 1),
  escalation_level   integer NOT NULL DEFAULT 0 CHECK (escalation_level >= 0),
  last_notified_at   timestamptz,
  next_notify_at     timestamptz,
  acknowledged_at    timestamptz,
  acknowledged_by    uuid,
  resolved_at        timestamptz,
  resolved_by_type   text CHECK (resolved_by_type IN ('system','human','agent')),
  resolved_by_id     uuid,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (org_id, host_id) REFERENCES ssh_host (org_id, id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS security_findings_active_uq
  ON security_findings (org_id, host_id, dedupe_key)
  WHERE status IN ('open','acknowledged');
CREATE INDEX IF NOT EXISTS security_findings_host_idx
  ON security_findings (org_id, host_id, status, last_seen_at DESC);
CREATE INDEX IF NOT EXISTS security_findings_notify_idx
  ON security_findings (next_notify_at)
  WHERE status IN ('open','acknowledged') AND next_notify_at IS NOT NULL;

-- -----------------------------------------------------------------------------
-- 8. Baselines aprobados (integridad SSH/cron, puertos, roles PG, salida esperada)
--    Una detección distinta NO se autoaprueba: queda status='pending' esperando
--    aprobación humana desde la UI.
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS server_baselines (
  id               uuid PRIMARY KEY,
  org_id           uuid NOT NULL,
  host_id          text NOT NULL,
  baseline_type    text NOT NULL CHECK (baseline_type IN
                   ('authorized_keys_sha256','etc_crontab_sha256','root_crontab_sha256',
                    'listening_ports','pg_roles','outbound_peers','backup_expectation')),
  value            jsonb NOT NULL,
  fingerprint      text NOT NULL CHECK (fingerprint ~ '^[a-f0-9]{64}$'),
  status           text NOT NULL DEFAULT 'pending'
                   CHECK (status IN ('pending','approved','superseded','rejected')),
  note             text NOT NULL DEFAULT '' CHECK (char_length(note) <= 500),
  proposed_at      timestamptz NOT NULL DEFAULT now(),
  proposed_by_type text CHECK (proposed_by_type IN ('system','human','agent')),
  proposed_by_id   uuid,
  approved_at      timestamptz,
  approved_by_type text CHECK (approved_by_type IN ('human','agent')),
  approved_by_id   uuid,
  superseded_at    timestamptz,
  FOREIGN KEY (org_id, host_id) REFERENCES ssh_host (org_id, id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS server_baselines_approved_uq
  ON server_baselines (org_id, host_id, baseline_type) WHERE status = 'approved';
CREATE UNIQUE INDEX IF NOT EXISTS server_baselines_pending_uq
  ON server_baselines (org_id, host_id, baseline_type, fingerprint) WHERE status = 'pending';

-- -----------------------------------------------------------------------------
-- 9. Incidentes, evidencia forense y acciones guiadas
--    La evidencia es inmutable: la app no hace UPDATE/DELETE; el FK RESTRICT
--    impide borrar un incidente con evidencia.
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS security_incident (
  id                uuid PRIMARY KEY,
  org_id            uuid NOT NULL,
  host_id           text NOT NULL,
  finding_id        uuid REFERENCES security_findings (id) ON DELETE SET NULL,
  playbook_key      text NOT NULL CHECK (playbook_key IN
                    ('malicious_process','cryptominer','webshell_or_persistence',
                     'db_exposure','credential_compromise','container_compromise','generic')),
  title             text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 200),
  summary           text NOT NULL DEFAULT '' CHECK (char_length(summary) <= 4000),
  severity          text NOT NULL CHECK (severity IN ('low','medium','high','critical')),
  status            text NOT NULL DEFAULT 'open'
                    CHECK (status IN ('open','investigating','contained','resolved','false_positive')),
  detected_at       timestamptz NOT NULL DEFAULT now(),
  contained_at      timestamptz,
  resolved_at       timestamptz,
  resolved_by_type  text CHECK (resolved_by_type IN ('human','agent')),
  resolved_by_id    uuid,
  evidence_complete boolean NOT NULL DEFAULT false,
  metadata          jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (org_id, host_id) REFERENCES ssh_host (org_id, id) ON DELETE CASCADE,
  UNIQUE (org_id, id)
);

CREATE INDEX IF NOT EXISTS security_incident_host_idx
  ON security_incident (org_id, host_id, detected_at DESC);
CREATE INDEX IF NOT EXISTS security_incident_open_idx
  ON security_incident (org_id, status, severity) WHERE status IN ('open','investigating');

CREATE TABLE IF NOT EXISTS incident_evidence (
  id               uuid PRIMARY KEY,
  org_id           uuid NOT NULL,
  incident_id      uuid NOT NULL REFERENCES security_incident (id) ON DELETE RESTRICT,
  host_id          text NOT NULL,
  kind             text NOT NULL CHECK (kind IN
                   ('process_list','connections','open_files','binary_hash','cmdline',
                    'logs','auth_logs','cron','containers','filesystem','metadata')),
  command_key      text NOT NULL,
  command_text     text NOT NULL CHECK (char_length(command_text) <= 4000),
  exit_code        integer,
  content          jsonb NOT NULL DEFAULT '{}'::jsonb,
  sha256           text NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
  truncated        boolean NOT NULL DEFAULT false,
  captured_at      timestamptz NOT NULL DEFAULT now(),
  captured_by_type text NOT NULL DEFAULT 'system' CHECK (captured_by_type IN ('system','human','agent')),
  captured_by_id   uuid,
  FOREIGN KEY (org_id, host_id) REFERENCES ssh_host (org_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS incident_evidence_incident_idx
  ON incident_evidence (incident_id, captured_at);

-- Acciones de contención: se PROponen; nada se ejecuta sin aprobación humana.
CREATE TABLE IF NOT EXISTS incident_action (
  id               uuid PRIMARY KEY,
  org_id           uuid NOT NULL,
  incident_id      uuid NOT NULL REFERENCES security_incident (id) ON DELETE RESTRICT,
  action_key       text NOT NULL CHECK (action_key IN
                   ('snapshot_before_delete','isolate_port','block_ip','disable_role',
                    'disable_user','kill_process','restart_container_clean',
                    'rotate_credentials','custom')),
  label            text NOT NULL CHECK (char_length(label) BETWEEN 1 AND 200),
  rationale        text NOT NULL DEFAULT '' CHECK (char_length(rationale) <= 1000),
  params           jsonb NOT NULL DEFAULT '{}'::jsonb,
  risk             text NOT NULL DEFAULT 'high' CHECK (risk IN ('low','medium','high')),
  requires_approval boolean NOT NULL DEFAULT true,
  status           text NOT NULL DEFAULT 'proposed'
                   CHECK (status IN ('proposed','approved','executed','failed','rejected','skipped')),
  proposed_at      timestamptz NOT NULL DEFAULT now(),
  approved_at      timestamptz,
  approved_by_type text CHECK (approved_by_type IN ('human','agent')),
  approved_by_id   uuid,
  executed_at      timestamptz,
  executed_by_type text CHECK (executed_by_type IN ('human','agent','system')),
  executed_by_id   uuid,
  result           jsonb,
  error            text,
  FOREIGN KEY (org_id, incident_id) REFERENCES security_incident (org_id, id) ON DELETE CASCADE
);

-- -----------------------------------------------------------------------------
-- 10. Canales de salida y bandeja de notificaciones (outbox con reintentos)
--     in_app no necesita fila en server_alert_channel: se materializa en
--     server_alert_delivery con channel_kind='in_app' y channel_id NULL.
--     Webhook/email referencian secretos de la bóveda (serverops.*), nunca
--     guardan tokens ni contraseñas en la tabla.
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS server_alert_channel (
  id               uuid PRIMARY KEY,
  org_id           uuid NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  kind             text NOT NULL CHECK (kind IN ('webhook','email')),
  name             text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  target           text NOT NULL DEFAULT '' CHECK (char_length(target) <= 500),
  secret_name      text CHECK (secret_name IS NULL OR secret_name ~ '^[a-z0-9][a-z0-9_.-]{0,62}$'),
  min_severity     text NOT NULL DEFAULT 'medium'
                   CHECK (min_severity IN ('info','low','medium','high','critical')),
  config           jsonb NOT NULL DEFAULT '{}'::jsonb,
  enabled          boolean NOT NULL DEFAULT true,
  created_by_type  text CHECK (created_by_type IN ('human','agent')),
  created_by_id    uuid,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS server_alert_delivery (
  id              uuid PRIMARY KEY,
  org_id          uuid NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  host_id         text,
  finding_id      uuid REFERENCES security_findings (id) ON DELETE CASCADE,
  incident_id     uuid REFERENCES security_incident (id) ON DELETE CASCADE,
  channel_id      uuid REFERENCES server_alert_channel (id) ON DELETE SET NULL,
  channel_kind    text NOT NULL CHECK (channel_kind IN ('in_app','webhook','email')),
  event_kind      text NOT NULL CHECK (event_kind IN
                  ('initial','reminder','escalation','resolved','incident','digest','test')),
  dedupe_key      text NOT NULL CHECK (char_length(dedupe_key) BETWEEN 1 AND 250),
  payload         jsonb NOT NULL DEFAULT '{}'::jsonb,
  status          text NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending','sent','failed','skipped')),
  attempts        integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  sent_at         timestamptz,
  read_at         timestamptz,
  last_error      text,
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS server_alert_delivery_dedupe_uq
  ON server_alert_delivery (org_id, dedupe_key);
CREATE INDEX IF NOT EXISTS server_alert_delivery_pending_idx
  ON server_alert_delivery (status, next_attempt_at) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS server_alert_delivery_inbox_idx
  ON server_alert_delivery (org_id, created_at DESC) WHERE channel_kind = 'in_app';

-- -----------------------------------------------------------------------------
-- 11. Resumen diario por organización
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS server_digest_config (
  org_id          uuid PRIMARY KEY REFERENCES organization (id) ON DELETE CASCADE,
  enabled         boolean NOT NULL DEFAULT true,
  timezone        text NOT NULL DEFAULT 'Europe/Madrid'
                  CHECK (timezone ~ '^[A-Za-z0-9_+./-]{1,64}$'),
  hour            integer NOT NULL DEFAULT 6 CHECK (hour BETWEEN 0 AND 23),
  minute          integer NOT NULL DEFAULT 30 CHECK (minute BETWEEN 0 AND 59),
  channels        text[] NOT NULL DEFAULT ARRAY['in_app']::text[]
                  CHECK (channels <@ ARRAY['in_app','webhook','email']::text[]),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS server_daily_report (
  id            uuid PRIMARY KEY,
  org_id        uuid NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  report_date   date NOT NULL,
  timezone      text NOT NULL DEFAULT 'Europe/Madrid',
  status        text NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending','generated','delivered','failed')),
  payload       jsonb NOT NULL DEFAULT '{}'::jsonb,
  generated_at  timestamptz,
  delivered_at  timestamptz,
  UNIQUE (org_id, report_date)
);

-- -----------------------------------------------------------------------------
-- 12. Semilla de reglas por organización: la hace el código
--     (ensureServerAlertRules(db, orgId)) al habilitar el primer host, para que
--     las orgs nuevas y las existentes tengan los mismos defaults versionados.
--     Defaults (resumen; ver docs/server-control-plane.md para la tabla completa):
--       disk_used_pct >= 92 high en todos los hosts (cooldown 6h, recordatorio 24h)
--       mem_available_pct < 10 high | < 5 critical
--       swap_used_pct >= 50 medium
--       load_per_core >= 1.5 (2 muestras) medium | >= 3 critical
--       cpu_anomalous_process pcpu > 170 o sostenido > 85/coro high
--       malware_process_name matches (sysd,xmrig,monero,kdevtmpfsi,kinsing,watch.sh) critical
--       hidden_exec_tmp exists high
--       container_restarting exists high
--       http_5xx_count > 50 en 5m high
--       pg_recovery_event exists critical
--       oom_kill_event exists high
--       outbound_mining_port matches (3333,4444,5555,7777,10128,14444) critical
--       outbound_new_peer high
--       ssh_auth_failures > 20 en 10m medium
--       web_auth_burst > 50 en 10m medium
--       fail2ban_inactive exists medium
--       db_port_exposed matches (5432,57432,58432,3306,6379) critical
--       listening_port_unexpected exists medium
--       pg_new_superuser exists critical
--       pg_new_login_role exists high
--       authorized_keys_changed exists critical
--       crontab_changed exists critical
--       backup_missing exists high
--       backup_too_small exists high
--       host_unreachable (3 corridas seguidas) medium
-- -----------------------------------------------------------------------------
