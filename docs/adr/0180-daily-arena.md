# ADR-0180 — An arena is open every day

- **Status:** Accepted
- **Date:** 2026-12-25

## Context

Only a tournament director could open a tournament, so on most days the tournaments page was empty and
a visitor had nothing to join.

## Decision

1. The process that hosts the tournament reporter opens one arena for each day (UTC) and starts it at
   once. It runs until midnight, and anybody with an account joins and leaves whenever they like. The
   speed changes from day to day: 3+2, 5+3, 10+0. `DAILY_ARENA=0` turns it off, and in the Helm chart
   `gateway.tournamentReporter.dailyArena: false`. An arena that starts late still ends at midnight.
   Nobody else may give a tournament the daily arena's name.
2. The arena's id is derived from the date. Two replicas therefore open the same arena, and the one that
   comes second finds it there. No lock or schedule is stored.
3. Whoever does not come to an arena game is withdrawn from the arena and may join again. Without this,
   an arena that lasts a day would keep pairing people with players who closed the page hours ago.
4. An arena game waits one minute for its players, as an accepted seek does. Other tournaments keep
   their five minutes, because there the next round waits for everybody anyway.

## Consequences

- The tournaments list gains one row a day.
- Point 3 and point 4 hold for every arena, not only the daily one.
