-- migrate:online-index rating_applications_black_idx
CREATE INDEX CONCURRENTLY rating_applications_black_idx
  ON rating_applications (black_id, variant, speed, position);
