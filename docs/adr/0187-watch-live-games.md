# ADR-0187 — A page of the games being played now

- **Status:** Accepted
- **Date:** 2026-12-26

## Context

Anyone could open a running game by its address, but nothing led to one. A visitor could not see that people were
playing, and a friend could not find the game of a friend.

## Decision

1. `/watch` shows up to 24 running games on small boards with their clocks: rated games first, then by the ratings of
   both players. Under them are the latest finished games. A speed can be chosen. Daily games are shown only when
   asked for, because nothing happens on them for hours.
2. `GET /v1/games/live` answers it. The database picks the games: a game with a pending flag deadline is running. The
   position is replayed from the events of each game, like everywhere else.
3. The page asks every three seconds, not over the socket of each game. One answer serves everybody for two seconds,
   so many viewers cost as much as one. The clocks count on in the page between answers.
4. A game keeps its place on the page. When it ends, its result stays for a moment before a new game takes the place,
   so a card never moves or changes under the pointer without notice. With no new game to take it, the place closes
   once nobody points at the list. The finished games are renewed under the same condition.
5. The lobby, the Play menu, a game that one watches and the profile of a player who is playing lead there or to the
   game itself. The question about one player is limited to 120 a minute for each address.

## Consequences

- Games without a clock are not shown, because they have no deadline.
- A move appears on the page a few seconds late. The game's own page shows it at once.
