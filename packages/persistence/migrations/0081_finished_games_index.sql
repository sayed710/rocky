-- migrate:online-index games_finished_idx
CREATE INDEX CONCURRENTLY games_finished_idx
  ON games (speed, ended_at DESC, id DESC) WHERE result <> '*' AND ply_count >= 10;
