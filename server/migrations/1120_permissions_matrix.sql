-- Permisos granulares sobre capacidades sensibles (crm.write, ads.publish, deploy.production...),
-- por encima de la membresía y la habilitación de tools en la sala.

-- Regla de la matriz. subject_type: org_role (admin|member), room_role (owner|editor|viewer|agent),
-- approver_role (etiqueta de org_member_role), user, agent o any (todos).
-- capability admite comodín final: "crm.*" o "*". room_id NULL = toda la organización.
CREATE TABLE permission_grant (
  id               uuid PRIMARY KEY,
  org_id           uuid NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  room_id          uuid REFERENCES room (id) ON DELETE CASCADE,
  subject_type     text NOT NULL CHECK (subject_type IN ('any', 'org_role', 'room_role', 'approver_role', 'user', 'agent')),
  subject_id       text NOT NULL DEFAULT '*',
  capability       text NOT NULL CHECK (capability ~ '^(\*|[a-z][a-z0-9_]*(\.([a-z][a-z0-9_]*|\*))*)$'),
  effect           text NOT NULL CHECK (effect IN ('allow', 'deny')),
  created_by_type  text NOT NULL CHECK (created_by_type IN ('human', 'agent')),
  created_by_id    uuid NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX permission_grant_key ON permission_grant
  (org_id, coalesce(room_id, '00000000-0000-0000-0000-000000000000'::uuid), subject_type, subject_id, capability);

-- Roles funcionales de aprobación (p. ej. finance_approver), independientes del rol de sala.
CREATE TABLE org_member_role (
  org_id      uuid NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  user_id     uuid NOT NULL REFERENCES app_user (id) ON DELETE CASCADE,
  role        text NOT NULL CHECK (role ~ '^[a-z][a-z0-9_]{1,40}$'),
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, user_id, role)
);

-- Política de aprobación por tool o capacidad: rol requerido y N de M aprobaciones.
CREATE TABLE approval_policy (
  id              uuid PRIMARY KEY,
  org_id          uuid NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  target          text NOT NULL CHECK (char_length(target) BETWEEN 1 AND 120),
  require_approval boolean NOT NULL DEFAULT true,
  approver_role   text,
  min_approvals   integer NOT NULL DEFAULT 1 CHECK (min_approvals BETWEEN 1 AND 10),
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, target)
);

CREATE TABLE tool_approval_vote (
  approval_id  uuid NOT NULL REFERENCES tool_approval (id) ON DELETE CASCADE,
  voter_type   text NOT NULL CHECK (voter_type IN ('human', 'agent')),
  voter_id     uuid NOT NULL,
  decision     text NOT NULL CHECK (decision IN ('approved', 'rejected')),
  reason       text NOT NULL DEFAULT '',
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (approval_id, voter_type, voter_id)
);

CREATE INDEX tool_audit_org_idx ON tool_audit (org_id, created_at DESC);
