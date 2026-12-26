# ADR-0196 — Today's training

- **Status:** Accepted
- **Date:** 2026-12-26

## Context

The site has rated puzzles, openings, endgames, a daily puzzle and the player's own mistakes, each on a page of its
own. Nothing told a player what to do today, and nothing brought them back tomorrow. Other sites sell a daily workout,
mostly the same one for everybody.

## Decision

1. `/training` shows a plan for the day of about 10, 20 or 40 minutes. It is made of what this player needs: mistakes
   from their reviews that are due again, else the opening mistakes that the page of ADR-0195 found; the opening that
   costs them points when the site teaches it, else the next one not learned; the next endgame not solved; puzzles at
   their rating; the puzzle of the day to warm up. What there is no time for comes round on another day.
2. The plan stays the same all day. Only another length or another account makes another plan, and what was done counts
   in it. A day that was finished stays finished. Mistakes put right elsewhere are taken out.
3. The pages of practice themselves report what was done, so an exercise counts wherever the player started it. A
   strip above those pages shows how far the plan is and leads to the next step.
4. A step for one opening or endgame is done with that one only. A day is finished when every step is done. Finished days in a row make the streak. A day ends at the player's own
   midnight.
5. Each skill shows a goal that is a few steps away, not the whole catalogue.
6. All of it is kept in the browser, like the progress in openings and endgames that it is made from.

## Consequences

- The plan is made and kept without an account and without the server. Its rated puzzles and its game ask the visitor to
  sign in or to play as a guest, which takes one click. Signing in adds the due mistakes.
- The streak does not follow the player to another device. When that progress moves to the account, the days should
  move with it.
- The browser decides what counts. Nothing is compared between players, so there is nothing to gain by cheating.
