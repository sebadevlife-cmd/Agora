-- Roomy etapa 5: despertar agentes con permiso aparte, confirmación y sin cadenas.
-- Cada despertar queda registrado con motivo, dueño, sala, agente, costo estimado y real.

ALTER TABLE roomy_wake
  ADD COLUMN confirmation_id uuid REFERENCES roomy_confirmation (id) ON DELETE SET NULL,
  ADD COLUMN error_code text;

CREATE INDEX roomy_wake_confirmation_idx ON roomy_wake (confirmation_id);
CREATE INDEX roomy_wake_job_idx ON roomy_wake (job_id);
