# ADR-0195: What your games say

- **Status:** Accepted
- **Date:** 2026-12-26

## Context

Every other big site tells players which openings cost them points and when they play badly, some of them only for money.
Here a game could be reviewed, but nothing looked at all of a player's games together. Most new players have their games
on another site, not on this one.

## Decision

1. `/insights` reads up to a thousand finished games of ordinary chess, from here, Chess.com or Lichess, and counts them
   in the browser. The other sites are asked directly by the visitor's browser, as when a game is imported (ADR-0181).
   Nothing of it is sent to or kept on our servers.
2. `GET /v1/users/{handle}/games?pgn=true` adds the moves of finished games, which anyone could already read one by one.
   They come from the event log (ADR-0154), at most thirty games a page and one after the other, so that a page never
   takes more than one connection, and an address may ask a hundred times a minute. A game whose log cannot be read is listed without
   moves. Rated games carry what both players were rated when they began.
3. An opening is judged by the points made in it less the points that the two ratings promised, and less what the player
   usually makes with that colour. Losing to stronger players is then not the opening's fault.
4. A habit is only told as a finding with ten games on each side, and when chance would put anything at all among the
   findings less than once in twenty times, however many comparisons were made. All the numbers behind it are on the page as well.
5. Repeated mistakes are moves played at least three times in the first fifteen, after White's second move. The site's engine
   looks at the two dozen that went worst. A move counts as a mistake when it gives away seven hundredths of the winning
   chances, or fifteen when it has a name of its own, because a gambit is a choice. They are practised on the same board;
   any move close to the best is right.
6. The names of openings are a file of their own, `/opening-names.txt`, made at build time from the table that the server
   uses (CC0). It is big and few pages need it. The server's own lookup stays closed during a live game.

## Consequences

- Counting a thousand games takes some seconds of the visitor's processor and the site they come from sets the pace.
- Guests see everything but the repeated mistakes, since the engine needs an account.
- The mistakes and the opening to fix stay in the browser, for the daily plan. Another device finds them again.
