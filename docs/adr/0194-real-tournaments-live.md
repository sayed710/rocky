# ADR-0194: Real tournaments, live

- **Status:** Accepted, points 2, 4 and 6 replaced by [ADR-0200](0200-tournaments-from-the-boards.md)
- **Date:** 2026-12-26

## Context

The other big sites relay the tournaments of the chess world move by move. Here a player could watch only games of this
site. We have no relay of our own, no agreement with organisers and no boards with sensors. Lichess relays these events
and offers them to everybody through an open API that any page may ask.

## Decision

1. `/broadcasts` lists what is on now, what comes and what is over, and finds a tournament by name. `/broadcasts/{round}`
   shows the boards of a round and the points so far. `/broadcasts/{round}/{game}` follows one game.
2. The visitor's browser asks Lichess directly, as it already does when games are imported. Our servers take no part and
   keep nothing. A round is asked about every ten seconds while it is played, once a minute before it, never after it or
   while the page is hidden. Every page says where the moves come from and links there.
3. The pictures of events and players are not shown. They belong to others.
4. Points are added up in the page from the boards of the round and the ones before it, because the table itself may not
   be read from another site. The page says so and links to the organisers' table.
5. Beyond following, a game can be guessed: the player chooses a move before seeing the next one. The same move earns
   three points. One that the engine finds as strong, within a fifth of a pawn, earns two. In a live game the move is
   foretold and judged when it is played.
6. Side lines in a relayed game are moves the board's sensors misread, so they are not shown.

## Consequences

- When Lichess does not answer, these pages say so and try again; the rest of the site does not notice.
- Lichess sees the address of a visitor who opens these pages, as with any link to another site.
- Without an account a guess is compared with the move played only, since the engine needs an account.
- The points of a guessed game are not kept.
