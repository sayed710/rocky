-- Older servers read every row of seeks as public. Keep invitations out of that table.
CREATE TABLE direct_seeks (LIKE seeks INCLUDING ALL);
ALTER TABLE direct_seeks
  ALTER COLUMN recipient_id SET NOT NULL,
  ADD FOREIGN KEY (recipient_id) REFERENCES users(id) ON DELETE CASCADE,
  ADD FOREIGN KEY (creator_id) REFERENCES users(id) ON DELETE CASCADE,
  ADD FOREIGN KEY (variant) REFERENCES variants(code),
  ADD FOREIGN KEY (game_id) REFERENCES games(id) DEFERRABLE INITIALLY DEFERRED;

WITH moved AS (
  DELETE FROM seeks WHERE recipient_id IS NOT NULL RETURNING *
)
INSERT INTO direct_seeks SELECT * FROM moved;

ALTER TABLE seeks ADD CONSTRAINT public_only CHECK (recipient_id IS NULL);
