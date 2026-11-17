-- Retiro reversible: conserva el estado documental, los archivos y el historial.
ALTER TABLE documents ADD COLUMN IF NOT EXISTS withdrawn_at TIMESTAMPTZ;
ALTER TABLE documents ADD COLUMN IF NOT EXISTS withdrawn_by INTEGER REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE documents ADD COLUMN IF NOT EXISTS withdrawal_reason TEXT;
