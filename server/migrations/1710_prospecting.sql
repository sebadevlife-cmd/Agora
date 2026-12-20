-- 1310 is reserved for the pending Work PR.
CREATE TABLE gtm_campaign (
  id uuid PRIMARY KEY,
  org_id uuid NOT NULL REFERENCES organization(id) ON DELETE CASCADE,
  room_id uuid NOT NULL REFERENCES room(id) ON DELETE CASCADE,
  brief jsonb NOT NULL,
  research_owner uuid,
  research_at timestamptz,
  research_ai boolean NOT NULL DEFAULT false,
  research_offset integer NOT NULL DEFAULT 0,
  runs_left integer NOT NULL DEFAULT 0 CHECK (runs_left BETWEEN 0 AND 7),
  active boolean NOT NULL DEFAULT false,
  archived boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  version integer NOT NULL DEFAULT 1
);
CREATE INDEX gtm_room ON gtm_campaign(room_id, created_at DESC);
CREATE TABLE gtm_contact (
  id uuid PRIMARY KEY,
  campaign_id uuid NOT NULL REFERENCES gtm_campaign(id) ON DELETE CASCADE,
  email text NOT NULL,
  profile jsonb NOT NULL,
  sequence jsonb NOT NULL,
  stage text NOT NULL DEFAULT 'draft' CHECK (stage IN ('draft','queued','sending','sent','unknown','failed','reply','interested','booked','lost','blocked')),
  step integer NOT NULL DEFAULT 0,
  due_at timestamptz,
  approved_by uuid,
  version integer NOT NULL DEFAULT 1,
  UNIQUE (campaign_id,email)
);
CREATE INDEX gtm_queue ON gtm_contact(due_at) WHERE stage='queued';
CREATE INDEX gtm_email ON gtm_contact(email);
CREATE TABLE gtm_suppression (
  org_id uuid NOT NULL REFERENCES organization(id) ON DELETE CASCADE,
  email text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(org_id,email)
);
CREATE TABLE gtm_event (
  id uuid PRIMARY KEY,
  campaign_id uuid NOT NULL REFERENCES gtm_campaign(id) ON DELETE CASCADE,
  contact_id uuid REFERENCES gtm_contact(id) ON DELETE CASCADE,
  actor_id uuid,
  kind text NOT NULL,
  detail jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX gtm_history ON gtm_event(campaign_id,created_at DESC);
CREATE UNIQUE INDEX gtm_receipt ON gtm_event(campaign_id,(detail->>'receipt')) WHERE detail ? 'receipt';
CREATE INDEX gtm_contact_history ON gtm_event(contact_id, created_at DESC);
