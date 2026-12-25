import { isDeepStrictEqual } from 'node:util';
import type { ArenaSnapshot } from '@chess-platform/tournament';

/**
 * What one change to a stored arena may never do, whichever store holds it. The arena keeps its
 * settings for life, but for one: starting it may set its length, since an arena that ends at a
 * fixed time and starts late has less time to run (ADR-0180).
 */
export function assertArenaMutation(before: ArenaSnapshot, after: ArenaSnapshot, nowMs: number): void {
  if (after.config.id !== before.config.id) throw new Error('Arena identity changed during mutation');
  const starts = before.state === 'registration' && after.state === 'running';
  const allowed = starts ? { ...before.config, durationMs: after.config.durationMs } : before.config;
  if (!isDeepStrictEqual(after.config, allowed)) throw new Error('Arena configuration is immutable');
  if (starts && after.startedAtMs !== nowMs) throw new Error('Arena start must use database time');
  if (before.startedAtMs !== undefined && after.startedAtMs !== before.startedAtMs) {
    throw new Error('Arena start instant is immutable');
  }
}
