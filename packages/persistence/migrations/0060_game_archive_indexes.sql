-- Match the archive cursor order for either seat, including tied start times.
CREATE INDEX games_white_archive ON games (white_id, started_at DESC, id DESC);
CREATE INDEX games_black_archive ON games (black_id, started_at DESC, id DESC);
