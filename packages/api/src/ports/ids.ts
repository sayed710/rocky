/**
 * @packageDocumentation
 * The id-generation port. The default delegates to the persistence layer's
 * UUIDv7 generator so ids remain time-ordered and index-friendly across the
 * whole system; tests can inject a deterministic sequence.
 */

import { createHash } from 'node:crypto';
import { uuidv7 } from '@chess-platform/persistence';

/** Generates unique identifiers (used for users, sessions, seeks, token jti). */
export interface IdGenerator {
  next(): string;
}

/** UUIDv7 generator (time-ordered, collision-free). */
export const uuidv7Generator: IdGenerator = {
  next: () => uuidv7(),
};

/** A UUID that is the same for the same text, in every process. */
export function uuidOf(text: string): string {
  const hex = createHash('sha256').update(text).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
