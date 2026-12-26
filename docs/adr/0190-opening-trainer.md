# ADR-0190 — An opening trainer

- **Status:** Accepted
- **Date:** 2026-12-26

## Context

The site names openings and shows the moves of the opening book, but a player could not learn one here. The other big
sites teach a set of openings line by line.

## Decision

1. `/openings` lists 32 openings in four groups, for White and for Black, and `/openings/{id}` teaches one. Each has two
   to five lines, 89 in all, written for this site with an idea for every line in both languages. The lines were
   checked with an engine: none leaves the player worse than the opening is known to be.
2. A line is gone through twice. First every move is given and marked on the board, then it is played from memory. The
   other side answers by itself.
3. A wrong move is put back with a word about it. A move that belongs to another line of the same opening is called
   good, not a mistake.
4. What was learned, alone or with help, is kept in the browser, as for the endgames. The two lists share one module.
5. The catalogue is part of the page's own code, about 11 KB compressed. Nothing is asked of the server.

## Consequences

- The trainer works without an account and while the server is away.
- Progress does not follow the player to another device.
- Lines are not repeated on a schedule, as mistakes are.
