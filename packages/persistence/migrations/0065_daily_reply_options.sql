-- A single legal response per anticipated move. Existing plans are preserved.
ALTER TABLE daily_replies DROP CONSTRAINT daily_replies_pkey,
  ADD PRIMARY KEY (game_id, expected);
