# ADR-0192 — Visitors see the page before the sign-in card

- **Status:** Accepted
- **Date:** 2026-12-26

## Context

Signed out, every page opened with the sign-in card on top. The leaderboard, tournaments, studies,
teams, courses, player profiles and search can all be read without an account, but a visitor on a phone
saw a form and had to scroll past it to find out what the page was.

## Decision

1. The card starts open only where the page is for playing or belongs to one person: the lobby,
   analysis, puzzles, mistakes, messages and your own profile. On every other page it is closed, a game
   that somebody came to watch included.
2. Where it is closed, the header has a "Sign in" button that opens it. It is the button a guest already
   had for "Register" (ADR-0179), and it appears only once the saved sign-in has been tried, so a member
   never sees it flash by. "Sign in" links inside a page open the same card.
3. A page with nothing chosen still shows something. The leaderboard lists the first five players of
   every time control, each list leading to its own standings. Ratings of different time controls are
   never mixed. Search has its own field in the page, since the one in the header is inside the menu on
   a phone.

## Consequences

- The leaderboard overview makes one small request for each time control instead of none.
- A new page has a closed card unless it is added to the list in `bootstrap.ts`.
