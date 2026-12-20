-- Restrict the weekly aggregation to completed rated games between two players.
CREATE INDEX games_rated_week ON games (ended_at) INCLUDE (white_id, black_id, result)
WHERE rated AND white_id <> black_id AND result IN ('1-0','0-1','1/2-1/2');
