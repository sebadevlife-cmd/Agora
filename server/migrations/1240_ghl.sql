CREATE TABLE ghl_connection (
  org_id uuid PRIMARY KEY REFERENCES organization(id) ON DELETE CASCADE,
  location_id text NOT NULL UNIQUE,
  generation uuid NOT NULL,
  token_ciphertext text NOT NULL,
  checked_at timestamptz NOT NULL DEFAULT now(),
  issue text
);
CREATE TABLE ghl_contact_proposal (
  id uuid PRIMARY KEY,
  org_id uuid NOT NULL REFERENCES organization(id) ON DELETE CASCADE,
  room_id uuid NOT NULL REFERENCES room(id) ON DELETE CASCADE,
  location_id text NOT NULL,
  generation uuid NOT NULL,
  name text NOT NULL,
  email text NOT NULL,
  created_by uuid NOT NULL,
  decided_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz,
  expires_at timestamptz NOT NULL DEFAULT now() + interval '30 minutes',
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','cancelled','unknown','created','matched','failed')),
  external_id text,
  issue text
);
CREATE INDEX ghl_room_cards ON ghl_contact_proposal(org_id,room_id,created_at DESC);
CREATE UNIQUE INDEX ghl_contact_in_flight ON ghl_contact_proposal(location_id,lower(email)) WHERE status IN ('unknown','created','matched');
