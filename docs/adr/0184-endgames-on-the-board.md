# ADR-0184 — Endgames played against the tablebase

- **Status:** Accepted
- **Date:** 2026-12-26

## Context

The endgame trainer was one server-side set of positions where the player typed a move and got a yes or no. The
other big sites let the player finish the ending on the board against a defence that makes no mistakes.

## Decision

1. `/endgames` lists 67 endgames in groups, and `/endgames/{id}` plays one. Every position was checked against the
   tablebase: it is won or drawn exactly as its goal says.
2. The replies and the verdicts come from the public endgame tablebase that Lichess runs
   (`tablebase.lichess.ovh`). The browser asks it directly, with no cookies and no referrer, and only the position is
   sent. A win that the fifty-move rule would spoil counts as a draw.
3. When it is losing the other side takes the longest way. When the ending is a draw every move is equal to the
   tablebase, so it takes the one that leaves the player the fewest right answers.
4. A move that gives the goal away is explained and taken back. A win ends with mate, or once the player is a rook or
   more ahead with no pawn left to stop. A draw is held for twelve moves.
5. What was solved, alone or with help, is kept in the browser.
6. The analysis page shows the tablebase's result and moves in standard positions with at most seven pieces. It asks
   only after our own engine has answered, because the server refuses the engine to a player with a live game.

## Consequences

- The old trainer page and its client are gone. Its server routes stay for now, with nothing using them.
- Without the tablebase an endgame cannot be played. The page says so and can ask again.
- Progress does not follow the player to another device.
