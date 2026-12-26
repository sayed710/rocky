# ADR-0197 — Puzzle runs, themes and missed puzzles

- **Status:** Accepted
- **Date:** 2026-12-26

## Context

Puzzles came one at a time with a rating. There was no way to play them for fun, to practise one idea, to go back to
the ones that went wrong, or to see which ideas a player is good at. The other sites have each of these, some of them
only for payment.

## Decision

1. `/puzzles/streak` is a run of puzzles, each harder than the last, that ends at the first wrong move. One puzzle may
   be skipped. A seed decides which puzzles come, so a run can be sent to a friend: `?run=<seed>&beat=<count>`. An open
   run survives a reload. When it ends the seed leaves the address, or the same run would start with known answers.
2. `/puzzles/themes` lists every theme of the shipped library, among them 19 named mates that the puzzles already
   carried. `/puzzles/themes/<theme>` explains the idea and starts a little under the player's rating.
3. `GET /v1/me/puzzles/themes?days=` gives what the rated puzzles say about each theme. The performance is the average
   rating of the puzzles plus `1000 * ((solved + 1) / (played + 2) - 0.5)`: solving half of them is playing at their
   level, and a few answers cannot move it far. The page compares a theme with the player's results as a whole and says
   nothing before three answers. The period can be 30 days, 90 days or everything.
4. `/puzzles/missed` brings back the puzzles missed anywhere: those the account knows from rated puzzles, and those this
   browser remembers from the unrated ones. A puzzle leaves the list when it is solved.
5. Rated puzzles, runs, themes and the library share one record of what was solved and missed, per user and browser.

## Consequences

- Nothing here changes a rating, so the browser may check the answers. The count in a friend's link is not proof.
- The best run and the solved puzzles stay in the browser. The strengths, the graph and the missed rated puzzles come
  from the account.
- No table was added; the themes are read from the attempts already stored.
