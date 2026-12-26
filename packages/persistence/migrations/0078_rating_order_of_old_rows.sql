-- Migration 0078: Numbers for the ratings applied before 0077 (ADR-0186)
--
-- They end at zero, below every number the sequence gives, so new ratings can be written while this runs. The order is
-- the one the applier used: that of the ending of each game in the log.

UPDATE rating_applications AS a
   SET position = o.position
  FROM (SELECT old.game_id,
               row_number() OVER (ORDER BY ended.xact_id, ended.server_ts, old.game_id) - count(*) OVER () AS position
          FROM rating_applications old
          LEFT JOIN game_events ended ON ended.game_id = old.game_id AND ended.type = 'GameEnded'
         WHERE old.position IS NULL) AS o
 WHERE a.game_id = o.game_id;
