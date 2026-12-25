# ADR-0182 — Learn from your mistakes

- **Status:** Accepted
- **Date:** 2026-12-26

## Context

A review shows where the player went wrong and is then forgotten. The other big sites turn those positions
into practice, and a position from one's own game is the puzzle a player learns most from.

## Decision

1. When a review with a player's own side finishes, the server keeps each of that side's mistakes, misses,
   missed wins and blunders as a card: the position, what was played, and the moves that solve it. This holds for
   games played here and for reviewed games from other sites. Ordinary chess only.
2. The engine's first choice solves a card, and so does its second when it keeps within 0.05 expected points. On the
   page any other move is checked with the engine by the same measure before it is called wrong.
3. Only the first try counts. Solved without help, a card returns after 1 day, then 3, 7 and 21 days, and is then
   memorised. A wrong try, a hint or showing the move brings it back after 10 minutes from the start.
4. A position a player already has a card for is not added again, so reviewing a game twice changes nothing.
   One the player asked to be rid of does not come back either.
5. The cards hold the engine's answers, so like the analysis board they are not given out during a live game against
   a person.
6. If the cards cannot be saved, the review is still returned and the failure is logged.

## Consequences

- ADR-0181 said nothing of an imported game is stored. The game still is not, but these positions are.
- A guest has cards too and keeps them on registering. Deleting the account deletes them.
