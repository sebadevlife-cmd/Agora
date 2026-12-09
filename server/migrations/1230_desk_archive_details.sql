-- Archivar un proyecto lo saca de la mesa sin borrarlo, así el chat no lo vuelve a crear.
-- Cada tarea puede guardar un texto libre de detalle.

ALTER TABLE desk_project DROP CONSTRAINT IF EXISTS desk_project_status_check;
ALTER TABLE desk_project ADD CONSTRAINT desk_project_status_check CHECK (status IN ('activo', 'espera', 'listo', 'archivado'));

ALTER TABLE desk_task ADD COLUMN IF NOT EXISTS details text NOT NULL DEFAULT '';
