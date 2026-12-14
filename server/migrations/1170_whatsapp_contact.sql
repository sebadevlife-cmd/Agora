-- Nombre y teléfono visibles del contacto. El texto del mensaje sigue opacado.
ALTER TABLE whatsapp_message ADD COLUMN contact_name text NOT NULL DEFAULT '';
ALTER TABLE whatsapp_message ADD COLUMN contact_phone text NOT NULL DEFAULT '';

UPDATE whatsapp_message
SET contact_phone = split_part(split_part(contact_key, '@', 1), ':', 1)
WHERE contact_phone = ''
  AND contact_key LIKE '%@s.whatsapp.net'
  AND length(split_part(split_part(contact_key, '@', 1), ':', 1)) BETWEEN 8 AND 15
  AND split_part(split_part(contact_key, '@', 1), ':', 1) ~ '^[0-9]+$';

UPDATE whatsapp_message
SET contact_name = regexp_replace(contact_label, ' ···[0-9]{4}$', '')
WHERE contact_name = ''
  AND contact_label <> ''
  AND contact_label NOT LIKE 'Contacto%'
  AND contact_label <> 'Grupo';
