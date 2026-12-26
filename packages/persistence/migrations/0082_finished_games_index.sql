-- migrate:online-index games_finished_idx
CREATE INDEX CONCURRENTLY games_finished_idx
  ON games (ended_at DESC) WHERE result <> '*' AND ply_count >= 10;
