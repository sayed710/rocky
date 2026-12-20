-- A paused turn has a new absolute deadline and a fresh fencing sequence.
CREATE FUNCTION public.daily_vacation_deadline() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  INSERT INTO public.flag_deadlines(game_id, seq, due_ms)
    VALUES (NEW.game_id, NEW.seq, (NEW.payload->>'dueAt')::bigint)
  ON CONFLICT (game_id) DO UPDATE SET seq=EXCLUDED.seq, due_ms=EXCLUDED.due_ms;
  RETURN NEW;
END;
$$;
CREATE TRIGGER daily_vacation_deadline AFTER INSERT ON public.game_events
  FOR EACH ROW WHEN (NEW.type='DailyVacation')
  EXECUTE FUNCTION public.daily_vacation_deadline();
