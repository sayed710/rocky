# ADR-0177 — Leela as a second opinion, and opponents from 1 to 8

- **Status:** Accepted
- **Date:** 2026-12-25
- **Extends:** ADR-0080 (engine opponents), ADR-0081 (the play-vs-computer dialog), ADR-0113 (engine analysis)

## Context

The analysis board asked one engine, and the computer opponent had three levels. Players asked for
Leela Chess Zero in both places, and for the eight numbered levels they know from Lichess.

## Decision

1. Leela runs behind an `EngineManager` of its own. She serves the same variants as Stockfish, and a
   manager sends a position to the first engine that plays it, so sharing one would leave the choice
   to registration order.
2. She exists only where `LC0_PATH` is set. `GET /v1/capabilities` reports `leela`, and the web
   client offers her only then. Asked for by name anywhere else, the API answers 503.
3. `POST /v1/analysis` takes an optional `engine`. Game review, puzzles and every other feature
   stay on Stockfish, whose scores their thresholds were measured against.
4. The dialog offers levels 1 to 8 for each engine. Sixteen accounts are seeded by migration 0072.
   The three older accounts stay for the games already played against them, and the API still takes
   their levels.
5. Stockfish is weakened by `Skill Level` and depth. Leela has neither, and is strong after a single
   look, so her lower levels pick among more moves (`PolicyTemperature`) and more loosely
   (`Temperature`).
6. A level's options are put back before the next search on the same worker. Before this, a weak
   opponent's `UCI_LimitStrength` stayed on for whatever that worker was asked next.
7. A pool serves what was asked of it while its only worker was starting, and tries a failed start
   again. With one worker that starts early, as Leela's does, such a request used to wait forever.
8. `POST /v1/games/bot` takes an optional `against`, a second engine in the player's place. Such a
   game plays on by itself once someone opens it, so its moves wait behind those a person is waiting
   for, take at least 0.9 seconds each where the clock allows it, and starting one is rate limited. A
   level cannot play itself, because a move is matched to its side by the account that made it.
9. A finished game between two engines may be reviewed by anyone signed in, both sides at once, and
   its `playerColor` is `null`. ADR-0136 keeps every other review to the players of the game: there it
   protects a person's own mistakes, and here there is no such person.

## Consequences

- The API and the gateway are separate processes and each loads the network, so a graphics card
  serving both holds it twice. A card whose memory runs out does not fail: the search hangs until
  the watchdog stops it, about a minute later.
- `LC0_PATH` set for the API alone lets a player start a game that Leela never moves in. Set it for
  both.
- The gateway takes up a game between two engines as it does any other against the computer: when
  someone opens it. The client opens the game it has just made. One that nobody opens makes no move
  and spends no engine time, and starts from its first move for whoever comes later. After the first
  move the flag expiry of ADR-0149 ends a game with a clock even if the gateway stopped in the middle of it.
- A game between two engines is not in the history of the person who started it; its link is.
- The levels are ordered by games between them, not matched to a rating.
