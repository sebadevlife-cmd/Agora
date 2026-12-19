-- Adopt the existing production ledger without replacing it or changing its rows.
-- Fresh installs need the same table, foreign keys and room/time index.
CREATE TABLE IF NOT EXISTS public.a2ui_governance_log (
  id uuid PRIMARY KEY,
  org_id uuid NOT NULL REFERENCES public.organization(id) ON DELETE CASCADE,
  room_id uuid NOT NULL REFERENCES public.room(id) ON DELETE CASCADE,
  kind text NOT NULL,
  workflow_key text NOT NULL DEFAULT 'general',
  actor_type text NOT NULL,
  actor_id uuid,
  actor_name text NOT NULL DEFAULT '',
  summary text NOT NULL,
  masked_kinds jsonb NOT NULL DEFAULT '{}'::jsonb,
  cost_eur numeric(10,4) NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'ok',
  artifact_id uuid,
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS a2ui_gov_room_idx
  ON public.a2ui_governance_log (room_id, created_at DESC);
