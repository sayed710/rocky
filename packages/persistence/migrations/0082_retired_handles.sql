-- Migration 0082: A deleted account stays empty, and its name is not given out again (ADR-0188)
--
-- Only a hash is kept, so the table says that a name was used here and not which one. The check runs after the row is
-- written: a registration that waited for the deletion to commit has taken the name by then, and must still see this.

CREATE TABLE retired_handles (
  handle_hash bytea PRIMARY KEY
);

CREATE FUNCTION refuse_retired_handle() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.retired_handles WHERE handle_hash = sha256(convert_to(lower(NEW.handle::text), 'UTF8'))) THEN
    RAISE EXCEPTION 'this name belonged to a deleted account' USING ERRCODE = 'unique_violation';
  END IF;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION refuse_retired_handle() FROM PUBLIC;

CREATE TRIGGER users_refuse_retired_handle AFTER INSERT OR UPDATE OF handle ON users
  FOR EACH ROW EXECUTE FUNCTION refuse_retired_handle();

-- Nothing new is written for a deleted account, or about it by others: a token that is still valid, a password reset
-- under way and a follower would otherwise fill it again. The answer is the one for a player who does not exist.
-- A trigger runs after the foreign keys (triggers fire by name, and theirs begin with "RI_"), so an insert that waited
-- for the deletion to commit sees it here.
CREATE FUNCTION refuse_deleted_account() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  field text;
BEGIN
  FOREACH field IN ARRAY TG_ARGV LOOP
    IF EXISTS (SELECT 1 FROM public.users WHERE id = (to_jsonb(NEW)->>field)::uuid AND flags->>'deleted' = 'true') THEN
      RAISE EXCEPTION 'this account is deleted' USING ERRCODE = 'foreign_key_violation';
    END IF;
  END LOOP;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION refuse_deleted_account() FROM PUBLIC;

-- Every table that points at a player, except those the server itself fills from finished games. Refusing a row there
-- would stop the work for the opponent too.
CREATE TRIGGER refuse_deleted_account AFTER INSERT ON community_forum_posts
  FOR EACH ROW EXECUTE FUNCTION refuse_deleted_account('author_id');
CREATE TRIGGER refuse_deleted_account AFTER INSERT ON community_forum_threads
  FOR EACH ROW EXECUTE FUNCTION refuse_deleted_account('author_id');
CREATE TRIGGER refuse_deleted_account AFTER INSERT ON community_join_requests
  FOR EACH ROW EXECUTE FUNCTION refuse_deleted_account('player_id');
CREATE TRIGGER refuse_deleted_account AFTER INSERT ON community_memberships
  FOR EACH ROW EXECUTE FUNCTION refuse_deleted_account('player_id');
CREATE TRIGGER refuse_deleted_account AFTER INSERT ON community_teams
  FOR EACH ROW EXECUTE FUNCTION refuse_deleted_account('created_by');
CREATE TRIGGER refuse_deleted_account AFTER INSERT ON credentials
  FOR EACH ROW EXECUTE FUNCTION refuse_deleted_account('user_id');
CREATE TRIGGER refuse_deleted_account AFTER INSERT ON daily_puzzles
  FOR EACH ROW EXECUTE FUNCTION refuse_deleted_account('user_id');
CREATE TRIGGER refuse_deleted_account AFTER INSERT ON direct_seeks
  FOR EACH ROW EXECUTE FUNCTION refuse_deleted_account('creator_id', 'recipient_id');
CREATE TRIGGER refuse_deleted_account AFTER INSERT ON identity_tokens
  FOR EACH ROW EXECUTE FUNCTION refuse_deleted_account('user_id');
CREATE TRIGGER refuse_deleted_account AFTER INSERT ON learning_courses
  FOR EACH ROW EXECUTE FUNCTION refuse_deleted_account('author_id');
CREATE TRIGGER refuse_deleted_account AFTER INSERT ON learning_progress
  FOR EACH ROW EXECUTE FUNCTION refuse_deleted_account('player_id');
CREATE TRIGGER refuse_deleted_account AFTER INSERT ON messaging_conversations
  FOR EACH ROW EXECUTE FUNCTION refuse_deleted_account('participant_a', 'participant_b');
CREATE TRIGGER refuse_deleted_account AFTER INSERT ON messaging_messages
  FOR EACH ROW EXECUTE FUNCTION refuse_deleted_account('sender_id');
CREATE TRIGGER refuse_deleted_account AFTER INSERT ON messaging_reads
  FOR EACH ROW EXECUTE FUNCTION refuse_deleted_account('participant_id');
CREATE TRIGGER refuse_deleted_account AFTER INSERT ON mistake_cards
  FOR EACH ROW EXECUTE FUNCTION refuse_deleted_account('user_id');
CREATE TRIGGER refuse_deleted_account AFTER INSERT ON player_collections
  FOR EACH ROW EXECUTE FUNCTION refuse_deleted_account('user_id');
CREATE TRIGGER refuse_deleted_account AFTER INSERT ON player_reports
  FOR EACH ROW EXECUTE FUNCTION refuse_deleted_account('assigned_to', 'reporter_id', 'subject_id');
CREATE TRIGGER refuse_deleted_account AFTER INSERT ON push_subscriptions
  FOR EACH ROW EXECUTE FUNCTION refuse_deleted_account('user_id');
CREATE TRIGGER refuse_deleted_account AFTER INSERT ON puzzle_attempts
  FOR EACH ROW EXECUTE FUNCTION refuse_deleted_account('user_id');
CREATE TRIGGER refuse_deleted_account AFTER INSERT ON puzzle_players
  FOR EACH ROW EXECUTE FUNCTION refuse_deleted_account('user_id');
CREATE TRIGGER refuse_deleted_account AFTER INSERT ON puzzle_races
  FOR EACH ROW EXECUTE FUNCTION refuse_deleted_account('host_id');
CREATE TRIGGER refuse_deleted_account AFTER INSERT ON roles
  FOR EACH ROW EXECUTE FUNCTION refuse_deleted_account('user_id');
CREATE TRIGGER refuse_deleted_account AFTER INSERT ON seeks
  FOR EACH ROW EXECUTE FUNCTION refuse_deleted_account('creator_id', 'recipient_id');
CREATE TRIGGER refuse_deleted_account AFTER INSERT ON sessions
  FOR EACH ROW EXECUTE FUNCTION refuse_deleted_account('user_id');
CREATE TRIGGER refuse_deleted_account AFTER INSERT ON social_blocks
  FOR EACH ROW EXECUTE FUNCTION refuse_deleted_account('blocked_id', 'blocker_id');
CREATE TRIGGER refuse_deleted_account AFTER INSERT ON social_follows
  FOR EACH ROW EXECUTE FUNCTION refuse_deleted_account('followee_id', 'follower_id');
CREATE TRIGGER refuse_deleted_account AFTER INSERT ON social_friend_requests
  FOR EACH ROW EXECUTE FUNCTION refuse_deleted_account('addressee_id', 'requester_id');
CREATE TRIGGER refuse_deleted_account AFTER INSERT ON studies
  FOR EACH ROW EXECUTE FUNCTION refuse_deleted_account('owner_id');
CREATE TRIGGER refuse_deleted_account AFTER INSERT ON study_collaborators
  FOR EACH ROW EXECUTE FUNCTION refuse_deleted_account('player_id');
CREATE TRIGGER refuse_deleted_account AFTER INSERT ON study_partner_sessions
  FOR EACH ROW EXECUTE FUNCTION refuse_deleted_account('owner_id');
CREATE TRIGGER refuse_deleted_account AFTER INSERT ON webauthn_credentials
  FOR EACH ROW EXECUTE FUNCTION refuse_deleted_account('user_id');
CREATE TRIGGER refuse_deleted_account AFTER INSERT ON webauthn_login_challenges
  FOR EACH ROW EXECUTE FUNCTION refuse_deleted_account('user_id');
