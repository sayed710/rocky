-- One revision per account and collection, including when the last item is deleted.
CREATE TABLE player_collections (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('stars','library')),
  revision integer NOT NULL CHECK (revision > 0),
  items jsonb NOT NULL CHECK (jsonb_typeof(items) = 'array'),
  PRIMARY KEY (user_id, kind)
);
