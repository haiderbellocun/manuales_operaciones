-- Conserva áreas, documentos, responsables y trazabilidad. Solo revoca acceso.
ALTER TABLE areas ADD COLUMN IF NOT EXISTS active BOOLEAN NOT NULL DEFAULT true;

UPDATE areas SET active = false WHERE id IN (7, 8) AND active;

UPDATE users u
SET status = 'Inactivo'
FROM areas a
WHERE a.id = u.area_id AND NOT a.active AND u.status <> 'Inactivo';
