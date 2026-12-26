-- migrate:online-index rating_applications_white_idx
CREATE INDEX CONCURRENTLY rating_applications_white_idx
  ON rating_applications (white_id, variant, speed, position);
