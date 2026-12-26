-- Migration 0078: The latest finished games, for the page that shows what is being played (ADR-0187)
--
-- Games that were called off or barely begun are not worth watching.

CREATE INDEX games_finished_idx ON games (ended_at DESC) WHERE result <> '*' AND ply_count >= 10;
