-- Migration 0083: Accounts that Google signs in (ADR-0189)
--
-- The subject is the number Google gives a person. It never changes, unlike their address.

CREATE TABLE google_accounts (
  subject    text PRIMARY KEY,
  user_id    uuid NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- An account that is being deleted is not joined to Google meanwhile (ADR-0188).
CREATE TRIGGER refuse_deleted_account AFTER INSERT ON google_accounts
  FOR EACH ROW EXECUTE FUNCTION refuse_deleted_account('user_id');
