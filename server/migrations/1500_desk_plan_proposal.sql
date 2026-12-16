-- Propuesta de rediseño de plan de una mesa: la genera el pulso o un agente y la decide una persona.
-- Nada cambia en las tareas hasta que una persona la acepta.

CREATE TABLE desk_plan_proposal (
  id                 uuid PRIMARY KEY,
  org_id             uuid NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  room_id            uuid NOT NULL REFERENCES room (id) ON DELETE CASCADE,
  project_id         uuid NOT NULL REFERENCES desk_project (id) ON DELETE CASCADE,
  status             text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'discarded', 'superseded')),
  source             text NOT NULL DEFAULT 'pulse' CHECK (source IN ('pulse', 'manual', 'agent')),
  summary            text NOT NULL CHECK (char_length(summary) BETWEEN 1 AND 800),
  reasoning          text NOT NULL DEFAULT '' CHECK (char_length(reasoning) <= 8000),
  changes            jsonb NOT NULL DEFAULT '[]'::jsonb,
  signature          text NOT NULL,
  generated_by_type  text NOT NULL CHECK (generated_by_type IN ('human', 'agent')),
  generated_by_id    uuid NOT NULL,
  generated_by_name  text NOT NULL,
  generator          text NOT NULL DEFAULT 'deterministic' CHECK (generator IN ('model', 'deterministic', 'manual')),
  decision_note      text NOT NULL DEFAULT '' CHECK (char_length(decision_note) <= 600),
  decided_by_type    text CHECK (decided_by_type IN ('human', 'agent')),
  decided_by_id      uuid,
  decided_by_name    text,
  decided_at         timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX desk_plan_proposal_room_idx ON desk_plan_proposal (room_id, created_at DESC);
CREATE INDEX desk_plan_proposal_project_idx ON desk_plan_proposal (project_id, status, created_at DESC);
