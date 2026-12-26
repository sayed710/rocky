-- Migration 0078: Numbers for the ratings applied before 0077 (ADR-0186)
--
-- They end at zero, below every number the sequence gives, so new ratings can be written while this runs. Rows applied
-- in one transaction share `applied_at`; rows are only ever added, so where they are stored says the order between them.

UPDATE rating_applications AS a
   SET position = o.position
  FROM (SELECT game_id,
               row_number() OVER (ORDER BY applied_at, ctid) - count(*) OVER () AS position
          FROM rating_applications
         WHERE position IS NULL) AS o
 WHERE a.game_id = o.game_id;
