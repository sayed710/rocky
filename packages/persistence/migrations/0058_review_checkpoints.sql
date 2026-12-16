-- Only unfinished reviews. A short lease fences concurrent attempts at the same batch.
CREATE TABLE review_checkpoints (
  owner_key text PRIMARY KEY,
  cursor_id uuid NOT NULL UNIQUE,
  progress jsonb NOT NULL,
  expires_at timestamptz NOT NULL,
  lease_id uuid,
  leased_until timestamptz
);
CREATE INDEX review_checkpoints_expiry ON review_checkpoints(expires_at);
