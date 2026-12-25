-- Migration 0073: Guests (ADR-0179)
--
-- A guest is an account with this role alone: no password, no email, and nothing but unrated games.
-- Making it a real account later swaps the role and keeps the id, and with it the games.

ALTER TABLE roles DROP CONSTRAINT roles_role_check;
ALTER TABLE roles ADD CONSTRAINT roles_role_check
  CHECK (role IN ('user', 'guest', 'coach', 'tournament_director', 'moderator', 'admin'));
