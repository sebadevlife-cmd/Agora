-- Textos estructurales de la interfaz. El contenido de las salas no vive acá.
CREATE TABLE ui_copy (
  key  text PRIMARY KEY,
  es   text NOT NULL,
  en   text NOT NULL
);

ALTER TABLE app_user
  ADD COLUMN locale text NOT NULL DEFAULT 'es' CHECK (locale IN ('es', 'en'));
