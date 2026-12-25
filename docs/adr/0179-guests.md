# ADR-0179 — Anyone can play without an account

- **Status:** Accepted
- **Date:** 2026-12-25

## Context

Nobody could play a move on Morphy, even against the computer, before giving a name, an email and a
password. The sites it competes with let a visitor play first.

## Decision

1. A guest is an ordinary row in `users` with the role `guest` alone, a handle of the form
   `Guest-1a2b3c4d`, and neither password nor email. Games, seeks and the gateway need no second kind
   of player. The row is made when a visitor asks to play, not when they visit, and at most 30 an hour
   from one address.
2. The router refuses a guest on every route that needs an account unless the route says `guests`. A
   route added later is closed to them until somebody decides otherwise. The answer is a 403 with
   `details.reason` = `guest`, so a client can offer an account instead of an error.
3. Guests play the computer and other people, analyse, and review their games. They play neither rated
   games, since a rating belongs to an account, nor daily ones, which outlive a guest. They challenge
   by name only somebody they have played, which is what a rematch is: a guest who is blocked could
   come back under another name.
4. Registering in a browser that holds a guest session turns that guest into the account, under the
   same id, so its games stay. The guest is known by the refresh cookie, or by the refresh token in the
   body for clients without cookies. The old sessions end.
5. Handles that start with `guest-` cannot be registered, and guests are left out of the player search.

## Consequences

- An access token already issued to the guest works until it expires, at most 15 minutes later, as after
  any sign-out. It belongs to the same person and still carries only the guest role.
- Finished games are found in search under the guest's name until the next reindex. Their pages show the
  new name at once.
- A guest lasts as long as the refresh cookie of that browser. Signing in to an existing account does
  not move a guest's games to it.
- Rows of guests who never return are kept, because their opponents' games point to them.
