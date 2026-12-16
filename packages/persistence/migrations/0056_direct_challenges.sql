-- A private seek is removed if its recipient is removed, never made public.
ALTER TABLE seeks ADD COLUMN recipient_id uuid REFERENCES users(id) ON DELETE CASCADE;
CREATE INDEX seeks_direct_open ON seeks (recipient_id, created_at) WHERE recipient_id IS NOT NULL AND game_id IS NULL;
