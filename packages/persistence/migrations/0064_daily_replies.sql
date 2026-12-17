-- Private intent never enters game_events. The triggering move and the reply
-- are appended in one transaction, or neither is committed.
CREATE TABLE daily_replies (
  game_id uuid PRIMARY KEY,
  owner_id uuid NOT NULL,
  ply integer NOT NULL CHECK (ply >= 0),
  expected text NOT NULL CHECK (expected ~ '^[a-h][1-8][a-h][1-8][qrbn]?$'),
  reply text NOT NULL CHECK (reply ~ '^[a-h][1-8][a-h][1-8][qrbn]?$')
);

CREATE FUNCTION public.clear_daily_reply() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  DELETE FROM public.daily_replies WHERE game_id = NEW.game_id;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.clear_daily_reply() FROM PUBLIC;
CREATE TRIGGER clear_daily_reply AFTER INSERT ON public.game_events
  FOR EACH ROW WHEN (NEW.type IN ('MovePlayed','GameEnded'))
  EXECUTE FUNCTION public.clear_daily_reply();
