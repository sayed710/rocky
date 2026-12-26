# ADR-0188 — Players can delete their account

- **Status:** Accepted
- **Date:** 2026-12-26

## Context

An account could be opened but not closed. The row of a player cannot simply be removed: the log of games is only ever
added to, and the games and ratings of opponents point at it.

## Decision

1. `POST /v1/auth/delete-account` asks for the password again and deletes at once. There is no waiting period.
2. One transaction deletes everything that is about the player alone: ways to sign in, sessions, ratings, friends,
   studies, saved analyses, puzzle progress and notifications. It takes the name, email address and country off the
   account row, and names it `deleted-` and sixteen random characters. The row and its id stay.
3. Games, messages and forum posts stay, because they are also the record of somebody else. They show the new name.
   Reports and the audit log stay for the moderators.
4. The two lists in `delete-account.ts` name every column that refers to a player. A test compares them with the
   foreign keys in the database, so a new table must say what happens to its rows.
5. The old name is never given out again, or a stranger could pass for the player. Only its hash is kept, and a trigger
   refuses it. The email address can be used for a new account.
6. The account is not deleted while the player is in a game with another person, is in a tournament that is not over, or
   owns a team that has other members. A team without other members is deleted too. The transaction holds the lock that
   starting a game takes, so a game cannot begin while the account goes.
7. Nothing new can be written for a deleted account, or about it by another player. The trigger `refuse_deleted_account`
   answers as if the player did not exist. It is on every table that points at a player, except the five that the server
   fills by itself (games, ratings, notifications, achievements and vacation days): an error there would stop the work for
   the opponent too.
8. Guests have nothing to delete: they have no email address or password, and their name says nothing about them.

## Consequences

- An access token that was already issued works until it expires, at most 15 minutes, like after signing out elsewhere.
  It can read, but the trigger stops it from filling the account again. No new session can start: an account without a
  role gets none.
- Search by meaning finds the player's old games again after the next `reindex-search`, because the stored vectors were
  made from the old name.
- A backup keeps the old data until it is itself removed.
