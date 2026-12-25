# ADR-0181 — Games from other sites

- **Status:** Accepted
- **Date:** 2026-12-25

## Context

Most people who come here already have hundreds of games on Chess.com or Lichess, and the first thing they
want to see is what a review says about one of those. Until now they had to find the PGN there, copy it and
paste it, and even then only the free analysis board opened: the full review was for games played here.

## Decision

1. The player's browser asks the other site directly, through the public lists both sites publish for this
   (`lichess.org/api/games/user/…`, `api.chess.com/pub/player/…`). Both allow it from any page. Our server
   neither sees the name nor makes the request, so there is no key, no shared rate limit and no proxy to abuse.
   The name is remembered on the device only.
2. `POST /v1/analysis/review` reviews a finished game sent as moves. The server replays it by the rules,
   gives it an id derived from its own content and runs the ordinary review on it, in the same batches and
   under the same limits. The game is not saved: only the moves reviewed so far are kept, for ten minutes,
   so that the next batch can go on from them, and the player's own mistakes, for practice (ADR-0182).
   A player with a live game is refused, as everywhere the engine is.
3. The review opens on the analysis page itself, with the same guide as a game played here. Any pasted PGN
   with a result can be reviewed the same way.
4. The opened game is kept in the page's own history entry and its last review in the tab's session storage,
   so a reload or Back does not lose the game or ask the engine twice.

## Consequences

- Variants we do not play (bughouse, antichess and others) are left out of the list.
- If one of the sites closes its list to browsers, that half stops and says the site did not answer; pasting a
  PGN keeps working.
- These games do not count in anybody's statistics or rating here.
