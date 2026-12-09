-- Packs de departamento "light": Dirección, Ventas, Operaciones y Finanzas, Legal,
-- Soporte, Producto y Talento. Tipos de pieza y política de datos por sala.

INSERT INTO artifact_type (key, label) VALUES
  ('okr_tree', 'Árbol de OKR'),
  ('strategic_plan', 'Plan estratégico'),
  ('decision_record', 'Registro de decisión'),
  ('meeting_minutes', 'Acta de reunión'),
  ('pipeline_review', 'Revisión de pipeline'),
  ('account_plan', 'Plan de cuenta'),
  ('outreach_sequence', 'Secuencia de prospección'),
  ('budget', 'Presupuesto'),
  ('cashflow_forecast', 'Previsión de caja'),
  ('invoice_batch', 'Lote de facturas'),
  ('purchase_request', 'Solicitud de compra'),
  ('legal_review', 'Revisión legal'),
  ('case_file', 'Expediente'),
  ('compliance_checklist', 'Checklist de cumplimiento'),
  ('dpia', 'Evaluación de impacto (EIPD)'),
  ('ticket_digest', 'Resumen de tickets'),
  ('kb_article', 'Artículo de base de conocimiento'),
  ('csat_report', 'Informe de satisfacción'),
  ('roadmap', 'Hoja de ruta'),
  ('prd', 'Documento de requisitos (PRD)'),
  ('research_synthesis', 'Síntesis de investigación'),
  ('job_description', 'Descripción de puesto'),
  ('candidate_scorecard', 'Evaluación de candidatos'),
  ('onboarding_plan', 'Plan de incorporación')
ON CONFLICT (key) DO NOTHING;

-- Residencia de datos por sala. strict: todo contexto que vaya a un modelo externo sale
-- seudonimizado aunque PII_PSEUDONYMIZE esté apagado, y los resúmenes entre salas sólo
-- muestran metadatos (nunca contenido) de estas salas.
CREATE TABLE room_data_policy (
  room_id          uuid PRIMARY KEY REFERENCES room (id) ON DELETE CASCADE,
  org_id           uuid NOT NULL REFERENCES organization (id) ON DELETE CASCADE,
  data_residency   text NOT NULL DEFAULT 'standard' CHECK (data_residency IN ('standard', 'strict')),
  region           text NOT NULL DEFAULT 'eu' CHECK (char_length(region) BETWEEN 2 AND 20),
  updated_by_type  text NOT NULL CHECK (updated_by_type IN ('human', 'agent')),
  updated_by_id    uuid NOT NULL,
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX room_data_policy_org_idx ON room_data_policy (org_id);
