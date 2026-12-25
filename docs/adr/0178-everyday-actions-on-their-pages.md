# ADR-0178 — Everyday actions live on their own pages, and an arena takes its players back

- **Status:** Accepted
- **Date:** 2026-12-25

## Context

Joining a tournament, opening one, creating a team or a study, and reporting a player were reachable
only through the "Tools" dialog, which asks for raw ids. The tournament page offered its own buttons,
but for daily tournaments alone. A player who left an arena stayed out of it: registering again
answered 200 and changed nothing.

## Decision

1. Each of these actions is a button on the page it is about: join, withdraw and start on the
   tournament, create on the lists of tournaments, teams and studies, report on the profile. They are
   gone from Tools, which keeps what has no page yet.
2. Registering again in a running arena undoes the withdrawal. The player keeps their points. Leaving
   an arena before it starts removes them, as in the other formats.
3. Both tournament views carry `withdrawn`, because the page cannot tell a player who left from one
   who is playing without it.
4. The page of a tournament played on the clock takes its players to a board that appears while they
   wait there, since that clock is already running. A board that was there when the page loaded is
   only linked, so going back from a game does not lead into it again.
5. A team's address is made from its name. The client adds a short code when the address is taken, and
   uses a code alone when the name has no Latin letters.
6. The study pages wait for the saved sign-in before they ask the server, and fetch their PGN with it. A
   private study was "not found" to its own owner whenever its page was opened directly.
7. A game opened from its tournament carries `?tournament=<id>`, and links back there when it ends.

## Consequences

- Leaving a running Swiss or round robin is still final and still forfeits the unfinished game, so
  the page asks first.
