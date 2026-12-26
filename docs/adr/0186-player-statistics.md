# ADR-0186 — What is behind a player's rating

- **Status:** Accepted
- **Date:** 2026-12-26

## Context

A profile showed one number for each rating pool. It did not say how the player got there, although
`rating_applications` has kept both ratings of every rated game since ADR-0150.

## Decision

1. `GET /v1/users/{handle}/ratings/{variant}/{speed}` returns the history of one pool, the highest and lowest rating,
   results with each colour, streaks, the average opponent, the strongest opponent beaten, and how games were won and
   lost. It is public, like the games themselves.
2. The API reads the rated games of the pool in the order their ratings were applied and works everything out in one
   pass (`rating-stats.ts`). `rating_applications` gets a number that says this order, because end times can tie or
   disagree with it. The number is added, filled in for old rows and indexed in separate migrations, so that ratings
   can be written while they run. Two indexes on it bound the read, and one address may ask 120 times a minute.
3. The graph has a point for every game up to 300 games. Beyond that it has the last rating of each day.
4. The profile opens on the pool that was played last. The shortest period with enough games to show is selected.

## Consequences

- Casual games and games against the computer are not counted, because they have no rating.
- The statistics cover the latest 10,000 games of a pool. They would have to be summed in SQL to go further back.
