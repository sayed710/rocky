# ADR-0183 — A personal puzzle rating

- **Status:** Accepted
- **Date:** 2026-12-26

## Context

The site has 20,000 rated puzzles, but a player had to guess their own level from four bands, and nothing told them
whether they were getting better. The other big sites give each player a puzzle rating and puzzles to match.

## Decision

1. The server hands out one puzzle at a time, near the player's rating or 250 points to either side when they ask for
   easier or harder ones, and within one theme when they choose it. A puzzle they have answered is not given again
   while others near that level are left.
2. The puzzle stays theirs until they answer it or ask for another difficulty or theme, so reloading does not trade a
   hard one for an easy one. When two pages ask at once, both get the same puzzle.
3. The first try decides: a wrong move, a hint or showing the solution counts as missed. The rating is Glicko-2
   against the puzzle's own rating. A new player starts at 1200 and moves fast. The deviation never falls below 60,
   so a rating keeps following its player.
4. `/puzzles` is the rated trainer. The library with its filters and no rating moved to `/puzzles/library`.
5. The API image ships the same library file as the browser.

## Consequences

- The solutions are public and the browser says whether a puzzle was solved. The rating is for the player alone, and
  there is no leaderboard of it.
- Guests are rated too and keep the rating on registering. Deleting the account deletes it.
