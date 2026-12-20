ALTER TABLE gtm_campaign
  ADD COLUMN autonomy smallint NOT NULL DEFAULT 0 CHECK (autonomy BETWEEN 0 AND 3),
  ADD COLUMN skill_owner uuid,
  ADD COLUMN hunter_limit smallint NOT NULL DEFAULT 0 CHECK (hunter_limit BETWEEN 0 AND 100),
  ADD COLUMN ramp_at timestamptz;
CREATE INDEX gtm_skill_usage ON gtm_event(campaign_id,kind,created_at);

-- Reserve before calling a metered provider. Never repeat an uncertain external action.
CREATE TABLE gtm_action (
  campaign_id uuid NOT NULL REFERENCES gtm_campaign(id) ON DELETE CASCADE,
  action_key text NOT NULL,
  contact_id uuid REFERENCES gtm_contact(id) ON DELETE CASCADE,
  kind text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','done','uncertain')),
  result jsonb,
  PRIMARY KEY(campaign_id,action_key)
);
CREATE UNIQUE INDEX gtm_one_booking ON gtm_action(contact_id) WHERE kind='book';
CREATE UNIQUE INDEX gtm_one_draft ON gtm_action(contact_id) WHERE kind='reply_draft' AND state<>'done';
ALTER TABLE gtm_action
  ADD COLUMN organizer uuid,
  ADD COLUMN starts_at timestamptz,
  ADD COLUMN ends_at timestamptz;
CREATE INDEX gtm_organizer ON gtm_action(organizer,starts_at) WHERE kind='book';
