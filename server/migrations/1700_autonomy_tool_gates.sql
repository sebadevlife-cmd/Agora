-- Los modos de sala ajustan las escrituras del repositorio, pero fusionar, desplegar o
-- reiniciar producción son puertas duras: siempre requieren una aprobación humana registrada.
-- Deja coherentes las salas que ya existían cuando el cambio de modo sólo tocaba filas
-- existentes o apagaba la aprobación de esas herramientas.

INSERT INTO room_tool_setting (room_id, tool_id, enabled, requires_approval, config, updated_by_type, updated_by_id)
SELECT r.id, t.tool_id, NULL,
       CASE WHEN t.gate THEN true ELSE r.autonomy_level = 'supervised' END,
       '{}'::jsonb, r.created_by_type, r.created_by_id
  FROM room r
  CROSS JOIN (VALUES
    ('github.create_branch', false),
    ('github.commit_files', false),
    ('github.open_pr', false),
    ('github.merge_pr', true),
    ('deploy.trigger', true),
    ('ops.deploy', true),
    ('ops.restart_agora', true)
  ) AS t(tool_id, gate)
ON CONFLICT (room_id, tool_id) DO UPDATE
  SET requires_approval = CASE WHEN EXCLUDED.requires_approval THEN true ELSE room_tool_setting.requires_approval END;

UPDATE room_tool_setting SET requires_approval = true
 WHERE requires_approval = false
   AND tool_id IN ('github.merge_pr', 'deploy.trigger', 'ops.deploy', 'ops.restart_agora');
