ALTER TABLE daily_replies DROP CONSTRAINT daily_replies_continuation_check,
  ADD CONSTRAINT daily_replies_continuation_check CHECK (
    length(continuation)<=1535 AND (continuation='' OR
      (array_length(string_to_array(continuation,'|'),1)<=8 AND
       continuation ~ '^([a-h][1-8][a-h][1-8][qrbn]? [a-h][1-8][a-h][1-8][qrbn]?[ |])*[a-h][1-8][a-h][1-8][qrbn]? [a-h][1-8][a-h][1-8][qrbn]?$')));
