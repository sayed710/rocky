-- One short-lived private invitation per host, including the final score.
CREATE TABLE puzzle_races (
  code uuid PRIMARY KEY,
  host_id uuid UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  state jsonb NOT NULL,
  expires_at timestamptz NOT NULL
);
CREATE INDEX puzzle_races_expiry ON puzzle_races(expires_at);
