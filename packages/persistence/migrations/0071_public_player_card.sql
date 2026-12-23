ALTER TABLE player_collections DROP CONSTRAINT player_collections_kind_check,
  ADD CONSTRAINT player_collections_kind_check CHECK (kind IN ('stars','library','profile'));
