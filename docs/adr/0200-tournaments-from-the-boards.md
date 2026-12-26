# ADR-0200: Tournaments straight from the boards

- **Status:** Accepted
- **Date:** 2026-12-26
- **Replaces:** points 2, 4 and 6 of [ADR-0194](0194-real-tournaments-live.md)

## Context

The tournament pages took their games from another chess site and had to say so. That site is not the source either: the
electronic boards in the hall send every move to LiveChess Cloud, a service of the maker of the boards, which answers
anybody who knows the id of a tournament. There is no public list of the ids. Federations and organisers write them on
their own websites. The largest events of FIDE are shown in a closed viewer of its own, without terms for others.

## Decision

1. The API server reads the boards, and the browser asks only our server: `GET /v1/broadcasts`, `/{round}`,
   `/{round}/{game}` and `/{round}/{game}/kinds`. A round is asked for once however many people look at it, and only its
   boards that can have changed are asked about again, stopped ones every quarter of an hour for a day, because moves are
   corrected by hand after the game. A visitor's address reaches nobody else.
2. Tournaments are found on a list of organisers' websites, through the open search those websites offer. Everybody is
   asked every half hour, one who did not answer after two minutes. A link of the boards pasted into the search opens a
   tournament nobody told us about.
3. What comes back is untrusted. The looked-up host must be one of the cloud's own machines, redirects are refused there,
   an organiser's website may send us on only within itself, answers have limits of time and size, every field is checked, and every move must be legal. A game is known up to the
   first move a board misread.
4. Boards left switched on say "live" for years. A round is live only within thirty hours of its first move.
5. A button shows what kind of move each played move was, on the piece that made it and in the list. Our own engine
   judges a game once for everybody who follows it, with the rules of the game review, goes on as the game does, and
   stops when nobody asks any more. The choice is kept in the browser. Nothing is shown while moves are guessed.
6. A guess that is not the move played waits a few seconds for the engine, which may find it as strong.

## Consequences

- Events that are only in FIDE's own viewer, such as the World Rapid and Blitz, are not here. They would need an
  agreement with FIDE.
- The boards tell neither ratings nor the hour of the next round, so the pages show the day only.
- The kinds are open to visitors without an account. They are about moves of tournament games that are already played,
  and never name a better move, so they are no help in a game on this site.
- The cloud has published no terms for its answers. If it closes them, these pages say that the boards do not answer.
- After a start of the server the first search takes about twenty seconds; it begins with the server, not with a visitor.
