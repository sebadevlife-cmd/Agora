-- Un proyecto queda activo arriba de la mesa. Los demás esperan, sin darse por terminados.

ALTER TABLE desk_project DROP CONSTRAINT IF EXISTS desk_project_status_check;
ALTER TABLE desk_project ADD CONSTRAINT desk_project_status_check CHECK (status IN ('activo', 'espera', 'listo'));
