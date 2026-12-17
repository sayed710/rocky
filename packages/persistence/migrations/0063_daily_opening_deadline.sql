-- Daily games without a readiness phase start at acceptance. Seq zero lets
-- the normal move trigger supersede the row and fences stale worker updates.
CREATE FUNCTION public.daily_opening_deadline() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  INSERT INTO public.flag_deadlines (game_id, seq, due_ms)
  VALUES (NEW.game_id, 0, (NEW.payload->>'at')::bigint + (NEW.payload #>> '{timeControl,initialMs}')::bigint)
  ON CONFLICT (game_id) DO NOTHING;
  RETURN NEW;
END;
$$;

CREATE TRIGGER daily_opening_deadline
  AFTER INSERT ON public.game_events FOR EACH ROW
  WHEN (NEW.seq = 0 AND NEW.type = 'GameCreated'
    AND NEW.payload->>'source' IS NULL AND NEW.payload #>> '{timeControl,kind}' = 'daily')
  EXECUTE FUNCTION public.daily_opening_deadline();

-- Only untouched openings. Never re-arm a stopped clock or a finished game.
INSERT INTO public.flag_deadlines (game_id, seq, due_ms)
SELECT e.game_id, 0, (e.payload->>'at')::bigint + (e.payload #>> '{timeControl,initialMs}')::bigint
FROM public.game_events e
WHERE e.seq = 0 AND e.type = 'GameCreated' AND e.payload->>'source' IS NULL
  AND e.payload #>> '{timeControl,kind}' = 'daily'
  AND NOT EXISTS (SELECT 1 FROM public.game_events later WHERE later.game_id = e.game_id AND later.seq > 0)
ON CONFLICT (game_id) DO NOTHING;
