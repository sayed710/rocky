CREATE TABLE daily_vacation_balance (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  days integer NOT NULL CHECK (days BETWEEN 0 AND 14),
  next_at bigint NOT NULL,
  until_ms bigint NOT NULL
);

