CREATE TABLE daily_puzzles (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  puzzle_day integer NOT NULL CHECK (puzzle_day >= 0),
  on_time boolean NOT NULL,
  PRIMARY KEY (user_id, puzzle_day)
);
