-- Migration 0077: The order in which ratings were applied (ADR-0186)
--
-- `rating_applications` already keeps both ratings of every rated game. The profile reads it by player, in the order
-- the ratings were applied. One applier works at a time, so numbers given on insert say that order; end times do not,
-- because games can share one or commit in another order. Adding the default after the column leaves the rows that are
-- already there alone, so the table is not rewritten while it is locked; 0078 numbers them.

CREATE SEQUENCE rating_applications_position_seq;
ALTER TABLE rating_applications ADD COLUMN position BIGINT;
ALTER TABLE rating_applications ALTER COLUMN position SET DEFAULT nextval('rating_applications_position_seq');
ALTER SEQUENCE rating_applications_position_seq OWNED BY rating_applications.position;
