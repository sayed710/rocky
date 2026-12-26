-- Migration 0076: Notifications (ADR-0185)
--
-- One row for each thing a player should know about. There is one per kind and subject: a second message in the same
-- conversation brings its row back as unread, it does not add another. `subject` is the game, seek, conversation or
-- follower it is about. `push_subscriptions` holds the browsers a player asked to be told on.

CREATE TABLE notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('turn', 'hurry', 'started', 'ended', 'challenge', 'message', 'follow')),
  subject uuid NOT NULL,
  actor_id uuid REFERENCES users(id) ON DELETE CASCADE,
  detail text,
  created_at timestamptz NOT NULL,
  read_at timestamptz,
  pushed_at timestamptz,
  expires_at timestamptz,
  UNIQUE (user_id, kind, subject)
);

CREATE INDEX notifications_unpushed_idx ON notifications (created_at) WHERE pushed_at IS NULL AND read_at IS NULL;
CREATE INDEX notifications_turn_idx ON notifications (subject) WHERE kind = 'turn';

CREATE TABLE push_subscriptions (
  endpoint text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  p256dh text NOT NULL,
  auth text NOT NULL,
  locale text NOT NULL,
  created_at timestamptz NOT NULL
);

CREATE INDEX push_subscriptions_user_idx ON push_subscriptions (user_id, created_at DESC);

-- A person, never one of our engines, and never a name that is no account.
CREATE FUNCTION notify_player(player uuid, about text, game uuid, opponent uuid, note text) RETURNS void
LANGUAGE sql SET search_path = pg_catalog, pg_temp AS $$
  INSERT INTO public.notifications (user_id, kind, subject, actor_id, detail, created_at)
  SELECT u.id, about, game, (SELECT o.id FROM public.users o WHERE o.id = opponent), note, now()
  FROM public.users u WHERE u.id = player AND u.flags->>'bot' IS DISTINCT FROM 'true'
  ON CONFLICT (user_id, kind, subject) DO UPDATE
    SET actor_id = EXCLUDED.actor_id, detail = EXCLUDED.detail, created_at = EXCLUDED.created_at, read_at = NULL, pushed_at = NULL;
$$;

-- Daily games are played by people who are not looking at the board, so the log itself tells them. Every writer of the
-- log is covered: a move over the socket, a reply prepared in advance, a deadline that passed. Telling them must never
-- cost a move, so whatever goes wrong here is a warning and the append goes on.
CREATE FUNCTION notify_daily_game() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  created jsonb;
  white uuid;
  black uuid;
  how text;
  won text;
BEGIN
  IF NEW.type = 'GameCreated' THEN
    created := NEW.payload;
  ELSE
    SELECT payload INTO created FROM public.game_events WHERE game_id = NEW.game_id AND seq = 0;
  END IF;
  IF created #>> '{timeControl,kind}' IS DISTINCT FROM 'daily' THEN
    RETURN NULL;
  END IF;
  BEGIN
    white := (created #>> '{players,white}')::uuid;
    black := (created #>> '{players,black}')::uuid;
    DELETE FROM public.notifications
    WHERE user_id IN (white, black) AND subject = NEW.game_id AND kind IN ('turn', 'hurry', 'started');
    IF NEW.type = 'GameCreated' THEN
      PERFORM public.notify_player(white, 'turn', NEW.game_id, black, NULL);
      PERFORM public.notify_player(black, 'started', NEW.game_id, white, NULL);
    ELSIF NEW.type = 'MovePlayed' THEN
      IF NEW.payload->>'by' = 'w' THEN
        PERFORM public.notify_player(black, 'turn', NEW.game_id, white, NEW.payload->>'san');
      ELSE
        PERFORM public.notify_player(white, 'turn', NEW.game_id, black, NEW.payload->>'san');
      END IF;
    ELSE
      how := NEW.payload->>'termination';
      won := NEW.payload->>'winner';
      -- The one who gave mate, or resigned, was there when it happened.
      IF NOT (how = 'checkmate' AND won IS NOT DISTINCT FROM 'w' OR how = 'resignation' AND won IS NOT DISTINCT FROM 'b') THEN
        PERFORM public.notify_player(white, 'ended', NEW.game_id, black,
          CASE WHEN won = 'w' THEN 'won' WHEN won = 'b' THEN 'lost' WHEN NEW.payload->>'result' = '*' THEN 'aborted' ELSE 'drawn' END);
      END IF;
      IF NOT (how = 'checkmate' AND won IS NOT DISTINCT FROM 'b' OR how = 'resignation' AND won IS NOT DISTINCT FROM 'w') THEN
        PERFORM public.notify_player(black, 'ended', NEW.game_id, white,
          CASE WHEN won = 'b' THEN 'won' WHEN won = 'w' THEN 'lost' WHEN NEW.payload->>'result' = '*' THEN 'aborted' ELSE 'drawn' END);
      END IF;
    END IF;
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'nobody was notified about game %: %', NEW.game_id, SQLERRM;
  END;
  RETURN NULL;
END;
$$;

CREATE TRIGGER notify_daily_game
  AFTER INSERT ON game_events
  FOR EACH ROW
  WHEN (NEW.type IN ('GameCreated', 'MovePlayed', 'GameEnded'))
  EXECUTE FUNCTION notify_daily_game();
