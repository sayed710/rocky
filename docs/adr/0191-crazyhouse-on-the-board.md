# ADR-0191 — Crazyhouse can be played on the board

- **Status:** Accepted
- **Date:** 2026-12-26

## Context

The server has offered Crazyhouse for a long time and accepts drops (`N@e4`), but the page could not make one, and a
position with a piece in hand could not be read by the board. The rules also gave a captured promoted queen to the
other side as a queen. It has to come back as the pawn it was.

## Decision

1. The rules remember which pieces were promoted, and the position text marks them with `~` (`Q~`), as other sites
   and engines do. Without the mark a game loaded again would forget it. Positions without the mark are still read.
2. The board shows both hands beside the players: five fixed places each, in the same order, so nothing moves under the
   pointer. A place is a button. It is pressed or dragged like a piece on the board, and the origin of its move is the
   server's own spelling (`N@`), so legal squares, premoves and hints need no second path.
3. The hands are drawn by the board view itself, which finds them by the board's id. The game screen and the analysis
   board have them. A board without the two elements works as before.

## Consequences

- A server older than this one does not read a position with `~`. Every service that reads live games must be updated
  together.
- The position editor keeps the hands of a position but cannot change them.
