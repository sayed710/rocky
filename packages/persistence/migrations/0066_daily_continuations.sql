ALTER TABLE daily_replies ADD COLUMN continuation text NOT NULL DEFAULT ''
  CHECK (length(continuation) <= 191 AND (continuation = '' OR
    continuation ~ '^([a-h][1-8][a-h][1-8][qrbn]? [a-h][1-8][a-h][1-8][qrbn]? ){0,14}[a-h][1-8][a-h][1-8][qrbn]? [a-h][1-8][a-h][1-8][qrbn]?$'));
