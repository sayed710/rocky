# ADR-0199 — Guess the rating

- **Status:** Accepted
- **Date:** 2026-12-26

## Context

Watching a game and saying how strong its players are is fun, and it teaches what mistakes belong to which level.
Elsewhere it is a video show or a small daily game with chosen positions. It needs many real games of all strengths with
their clocks, which this site does not have yet.

## Decision

1. The games come from the rated arenas of Lichess that are being played or have just ended. The browser asks the public
   interface directly, as it does for broadcasts ([ADR-0194](0194-real-tournaments-live.md)): without an account, without
   anything about the visitor, one request after another, and it hangs up when it has enough. The page names the source.
2. Two arenas with a limit to the rating, an open one and the winner of an open one give games from about 700 to 2600.
   The first game is shown as soon as it has arrived.
3. Most players are in the middle. So that weak and strong games come up as often as others, a strength is drawn first and
   then the game closest to it. A game that was guessed is not shown again.
4. Only games that say something are used: ordinary chess of three minutes or more, 15 to 80 moves, finished on the board,
   by resignation or on time, settled ratings at most 200 apart, and nobody who halved their own clock.
5. The guess is one number for both players. Within 50 it earns 100 points, and nothing from 500 on. Five games are a
   round. Names and ratings are hidden until the guess.
6. The browser keeps the average distance and whether the guesses lean too high or too low, and says so after a round.

## Consequences

- When Lichess does not answer, there is no game; the page says why and offers to try again.
- Ratings are those of Lichess, which are higher than those of a federation at the same strength.
- Once this site has enough games of its own, `findGames` is the one place to change.
