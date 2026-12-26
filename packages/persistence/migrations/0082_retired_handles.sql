-- Migration 0082: Names of deleted accounts are not given out again (ADR-0188)
--
-- Only a hash is kept, so the table says that a name was used here and not which one. The check runs after the row is
-- written: a registration that waited for the deletion to commit has taken the name by then, and must still see this.

CREATE TABLE retired_handles (
  handle_hash bytea PRIMARY KEY
);

CREATE FUNCTION refuse_retired_handle() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.retired_handles WHERE handle_hash = sha256(convert_to(lower(NEW.handle::text), 'UTF8'))) THEN
    RAISE EXCEPTION 'this name belonged to a deleted account' USING ERRCODE = 'unique_violation';
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER users_refuse_retired_handle AFTER INSERT OR UPDATE OF handle ON users
  FOR EACH ROW EXECUTE FUNCTION refuse_retired_handle();
