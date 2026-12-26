-- Migration 0077: A player's rated games by pool (ADR-0186)
--
-- `rating_applications` already keeps both ratings of every rated game. The profile reads it by player.

CREATE INDEX rating_applications_white_idx ON rating_applications (white_id, variant, speed);
CREATE INDEX rating_applications_black_idx ON rating_applications (black_id, variant, speed);
