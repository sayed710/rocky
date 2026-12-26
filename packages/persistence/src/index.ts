/**
 * @packageDocumentation
 * `@chess-platform/persistence` — the durable data layer. The root entry point is
 * dependency-free (no `pg`): the {@link EventStore} contract, the in-memory
 * implementation, Glicko-2, UUIDv7, errors, and repository interfaces. The
 * Postgres-backed implementations are exposed via the `@chess-platform/persistence/pg`
 * subpath so consumers that only need the interfaces (e.g. the realtime gateway)
 * never pull in the driver.
 */

export * from './errors';
export * from './arena-mutation';
export * from './ids';
export * from './glicko2';
export * from './event-store';
export * from './terminal-event-retry';
export * from './in-memory-terminal-event-inbox';
export * from './repositories';
export * from './study-partner';
export * from './in-memory-study-partner';
export * from './player-reports';
export * from './mistakes';
export * from './puzzle-ratings';
export * from './notifications';
export * from './in-memory-player-reports';
export * from './search-backfill';

export * from './analysis-cache';
export * from './games-projection';
export * from './rating-eligibility';

export * from './vacation.js';
