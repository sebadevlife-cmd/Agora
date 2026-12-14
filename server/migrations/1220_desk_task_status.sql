-- Estados de la tarea, al estilo de un tablero: por hacer, en curso, en revisión, bloqueado, listo.

ALTER TABLE desk_task DROP CONSTRAINT IF EXISTS desk_task_status_check;
ALTER TABLE desk_task ADD CONSTRAINT desk_task_status_check CHECK (status IN ('pendiente', 'en curso', 'en revision', 'bloqueado', 'listo'));
