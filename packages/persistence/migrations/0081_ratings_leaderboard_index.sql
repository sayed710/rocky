-- migrate:online-index ratings_leaderboard_idx
CREATE INDEX CONCURRENTLY ratings_leaderboard_idx
  ON ratings (variant, speed, rating DESC);
