# ADR-0198 — Solo chess

- **Status:** Accepted
- **Date:** 2026-12-26

## Context

Solo chess is a puzzle for one player: every move takes a piece, a piece takes twice at most, the king is never taken,
and one piece is left at the end. It trains seeing captures and planning backwards, and it can be played without
knowing openings or having an account. Another site has it with a fixed collection; this one had nothing like it.

## Decision

1. The boards are made, not stored. The maker starts from the last piece and undoes captures, so every board can be
   cleared. Of several boards it keeps the one that somebody who takes at random would clear least often.
2. A number decides the board. `/solo?level=<n>` is one of 999 levels of 3 to 12 pieces and `/solo/today` is the board
   of the day, easier on Monday than on Sunday. Both are the same for everybody, so they can be shared by their address: the one of a day is shared as
   `/solo/today?day=<n>`, and clearing another day's board does not count for the days in a row.
   For the same reason the maker may not change once players have their levels.
3. `/solo/rush` is three minutes for as many boards as possible. A board may be left out for ten seconds.
4. The hint is computed, not stored: it shows a capture that still leads to the end, or says that there is none any more
   and offers to go back to where there was one.
5. The board component draws it with two facts of its own: a piece that may take once more carries a mark, and one that
   may not turns black. Marks on squares (`setNotes`) are also described to a screen reader.
6. Progress is kept in the browser.

## Consequences

- No server, no account and no download are needed.
- Boards of eleven and twelve pieces are not compared by luck, because that would keep a phone busy too long. They are
  hard enough by their size.
