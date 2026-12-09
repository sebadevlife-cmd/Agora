-- Pack Tecnología & AI Factory: tipos de pieza de la fábrica de software.
-- Los esquemas de contenido viven en src/packs/ai-factory/artifacts.ts.
INSERT INTO artifact_type (key, label) VALUES
  ('spec', 'Especificación'),
  ('adr', 'Decisión de arquitectura (ADR)'),
  ('code_change', 'Cambio de código'),
  ('test_report', 'Informe de pruebas'),
  ('security_report', 'Informe de seguridad'),
  ('runbook', 'Runbook'),
  ('incident_postmortem', 'Incidente y postmortem'),
  ('automation_flow', 'Flujo de automatización')
ON CONFLICT (key) DO NOTHING;
