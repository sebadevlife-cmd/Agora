-- Ciberinteligencia defensiva: línea base aprobada, alias locales y decisiones con
-- tarjeta A2UI. El piloto vigila los permisos de herramientas de una sola sala.

INSERT INTO artifact_type (key, label) VALUES ('cti_finding', 'Hallazgo CTI') ON CONFLICT (key) DO NOTHING;

CREATE TABLE cti_baseline (
  room_id           uuid PRIMARY KEY REFERENCES room (id) ON DELETE CASCADE,
  org_id            uuid NOT NULL,
  snapshot          jsonb NOT NULL,
  fingerprint       text NOT NULL,
  approved_by_type  text NOT NULL CHECK (approved_by_type IN ('human', 'agent')),
  approved_by_id    uuid NOT NULL,
  approved_at       timestamptz NOT NULL DEFAULT now()
);

-- Correspondencia local de los alias: nunca sale de la base.
CREATE TABLE cti_alias (
  room_id        uuid NOT NULL REFERENCES room (id) ON DELETE CASCADE,
  kind           text NOT NULL CHECK (kind IN ('persona', 'agente')),
  original_hash  text NOT NULL,
  original       text NOT NULL,
  alias          text NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (room_id, kind, original_hash)
);

CREATE TABLE cti_decision (
  id                  uuid PRIMARY KEY,
  org_id              uuid NOT NULL,
  room_id             uuid NOT NULL REFERENCES room (id) ON DELETE CASCADE,
  target_room_id      uuid NOT NULL REFERENCES room (id) ON DELETE CASCADE,
  finding_artifact_id uuid REFERENCES artifact (id) ON DELETE SET NULL,
  finding_key         text NOT NULL,
  title               text NOT NULL,
  scope               text NOT NULL,
  evidence            jsonb NOT NULL DEFAULT '[]'::jsonb,
  evidence_ref        text,
  owner               text NOT NULL,
  expected_effect     text NOT NULL,
  actions             jsonb NOT NULL DEFAULT '[]'::jsonb,
  fingerprint         text NOT NULL,
  status              text NOT NULL DEFAULT 'pending'
                      CHECK (status IN ('pending', 'approved', 'evidence_requested', 'dismissed', 'stale')),
  reason              text,
  card_message_id     uuid,
  decided_by_type     text,
  decided_by_id       uuid,
  decided_at          timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX cti_decision_once_idx ON cti_decision (room_id, finding_key, fingerprint);
CREATE INDEX cti_decision_pending_idx ON cti_decision (room_id, status, created_at DESC);
