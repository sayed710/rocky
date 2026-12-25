-- Migration 0075: A personal puzzle rating (ADR-0183)
--
-- `puzzle_players` holds one Glicko-2 rating per player and the puzzle they were given last, which stays theirs
-- until they answer it or ask for another difficulty or theme. `puzzle_attempts` holds the latest answer to each puzzle, with the rating it led to.

CREATE TABLE puzzle_players (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  rating double precision NOT NULL,
  rd double precision NOT NULL CHECK (rd > 0),
  vol double precision NOT NULL CHECK (vol > 0),
  played integer NOT NULL DEFAULT 0 CHECK (played >= 0),
  solved integer NOT NULL DEFAULT 0 CHECK (solved BETWEEN 0 AND played),
  streak integer NOT NULL DEFAULT 0 CHECK (streak >= 0),
  best_streak integer NOT NULL DEFAULT 0 CHECK (best_streak >= streak),
  current text,
  difficulty text NOT NULL
);

CREATE TABLE puzzle_attempts (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  puzzle_id text NOT NULL,
  solved boolean NOT NULL,
  rating integer NOT NULL,
  change integer NOT NULL,
  at timestamptz NOT NULL,
  PRIMARY KEY (user_id, puzzle_id)
);

CREATE INDEX puzzle_attempts_recent_idx ON puzzle_attempts (user_id, at DESC);
