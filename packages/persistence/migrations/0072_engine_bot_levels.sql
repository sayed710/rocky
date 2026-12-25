-- Migration 0072: Seed the numbered Stockfish and Leela opponents (ADR-0177)

-- `users.id` and `users.handle` are both unique, and nothing here skips a conflict: if an account
-- already holds one of these ids or names the insert stops and Postgres names it. Move that account
-- and run the migrations again. Skipping an occupied id would let its owner play as an engine. The
-- check that 0021 did first needs a DO block, which `check:variant-parity` does not allow in a new
-- migration.
INSERT INTO users (id, handle, flags) VALUES
  ('00000000-0000-7000-8000-000000000011', 'gambit-stockfish-1', '{"bot": true}'::jsonb),
  ('00000000-0000-7000-8000-000000000012', 'gambit-stockfish-2', '{"bot": true}'::jsonb),
  ('00000000-0000-7000-8000-000000000013', 'gambit-stockfish-3', '{"bot": true}'::jsonb),
  ('00000000-0000-7000-8000-000000000014', 'gambit-stockfish-4', '{"bot": true}'::jsonb),
  ('00000000-0000-7000-8000-000000000015', 'gambit-stockfish-5', '{"bot": true}'::jsonb),
  ('00000000-0000-7000-8000-000000000016', 'gambit-stockfish-6', '{"bot": true}'::jsonb),
  ('00000000-0000-7000-8000-000000000017', 'gambit-stockfish-7', '{"bot": true}'::jsonb),
  ('00000000-0000-7000-8000-000000000018', 'gambit-stockfish-8', '{"bot": true}'::jsonb),
  ('00000000-0000-7000-8000-000000000021', 'gambit-leela-1', '{"bot": true}'::jsonb),
  ('00000000-0000-7000-8000-000000000022', 'gambit-leela-2', '{"bot": true}'::jsonb),
  ('00000000-0000-7000-8000-000000000023', 'gambit-leela-3', '{"bot": true}'::jsonb),
  ('00000000-0000-7000-8000-000000000024', 'gambit-leela-4', '{"bot": true}'::jsonb),
  ('00000000-0000-7000-8000-000000000025', 'gambit-leela-5', '{"bot": true}'::jsonb),
  ('00000000-0000-7000-8000-000000000026', 'gambit-leela-6', '{"bot": true}'::jsonb),
  ('00000000-0000-7000-8000-000000000027', 'gambit-leela-7', '{"bot": true}'::jsonb),
  ('00000000-0000-7000-8000-000000000028', 'gambit-leela-8', '{"bot": true}'::jsonb);
