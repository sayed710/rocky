-- Migration 0074: Mistakes to learn from (ADR-0182)
--
-- One row for each position in which a reviewed game shows its player going wrong. `due_at` is when it is
-- asked next; NULL once it is memorised. A `dropped` card is one the player asked to be rid of. It stays, so that
-- reviewing the same game again does not bring it back.

CREATE TABLE mistake_cards (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  game_id uuid NOT NULL,
  outside boolean NOT NULL,
  ply integer NOT NULL CHECK (ply > 0),
  fen text NOT NULL,
  played text NOT NULL,
  accepted jsonb NOT NULL CHECK (jsonb_typeof(accepted) = 'array'),
  line jsonb NOT NULL CHECK (jsonb_typeof(line) = 'array'),
  grade text NOT NULL,
  box smallint NOT NULL DEFAULT 0 CHECK (box >= 0),
  due_at timestamptz,
  dropped boolean NOT NULL DEFAULT false
);

-- The same position is one card, whatever its move counters said.
CREATE UNIQUE INDEX mistake_cards_position_idx ON mistake_cards (user_id, regexp_replace(fen, ' \d+ \d+$', ''));

CREATE INDEX mistake_cards_due_idx ON mistake_cards (user_id, due_at, id);
