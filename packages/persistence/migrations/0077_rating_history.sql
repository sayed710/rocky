-- Migration 0077: A player's rated games by pool (ADR-0186)
--
-- `rating_applications` already keeps both ratings of every rated game. The profile reads it by player, in the order
-- the ratings were applied. One applier works at a time, so numbers given on insert say that order; end times do not,
-- because games can share one or commit in another order. Rows from before get theirs in the order they were stored.

ALTER TABLE rating_applications ADD COLUMN position BIGINT GENERATED ALWAYS AS IDENTITY;
CREATE INDEX rating_applications_white_idx ON rating_applications (white_id, variant, speed, position);
CREATE INDEX rating_applications_black_idx ON rating_applications (black_id, variant, speed, position);
