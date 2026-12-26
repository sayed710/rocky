-- Migration 0083: Accounts that Google signs in (ADR-0189)
--
-- The subject is the number Google gives a person. It never changes, unlike their address.

CREATE TABLE google_accounts (
  subject    text PRIMARY KEY,
  user_id    uuid NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now()
);
