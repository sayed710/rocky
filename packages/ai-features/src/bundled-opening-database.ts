/**
 * Bundled opening database — the names of about 3,900 opening lines, from the CC0
 * `lichess-org/chess-openings` list (see `opening-lines.ts`).
 *
 * The list holds names and moves only. It has no game statistics, so neither do
 * these entries: `stats` is always absent rather than estimated.
 */

import { Position } from '@chess-platform/core';
import { OPENING_LINES } from './opening-lines.js';
import type { OpeningContinuation, OpeningEntry, OpeningDatabase, OpeningLookupResult } from './opening-database.js';
import type { MoveUci } from './types.js';

// ---------------------------------------------------------------------------
// Dataset
// ---------------------------------------------------------------------------

/** How many replies an entry offers. The first moves have up to twenty named ones. */
const MAX_CONTINUATIONS = 6;

const ROWS = OPENING_LINES.split('\n').map((row) => {
  const [eco, name, line] = row.split('\t') as [string, string, string];
  return { eco, name, line };
});

const NAMED = new Map(ROWS.map((row) => [row.line, row]));

/** For each position on a named line: its book replies, and how many named lines each leads to. */
const REPLIES = new Map<string, Map<MoveUci, number>>();
for (const { line } of ROWS) {
  const moves = line.split(' ');
  for (let ply = 1; ply < moves.length; ply++) {
    const before = moves.slice(0, ply).join(' ');
    const replies = REPLIES.get(before) ?? new Map<MoveUci, number>();
    replies.set(moves[ply]!, (replies.get(moves[ply]!) ?? 0) + 1);
    REPLIES.set(before, replies);
  }
}

/** The book replies to a line, the ones with the most named theory behind them first. */
function continuationsOf(line: string): readonly OpeningContinuation[] {
  const replies = [...REPLIES.get(line) ?? []].sort((a, b) => b[1] - a[1]).slice(0, MAX_CONTINUATIONS);
  if (replies.length === 0) return [];
  const position = line.split(' ').reduce((at, move) => at.play(move), Position.initial());
  return replies.map(([move]) => {
    const played = position.legalMoves().find((legal) => position.toUci(legal) === move)!;
    const named = NAMED.get(`${line} ${move}`);
    return { move, san: position.toSan(played), ...(named && { eco: named.eco, name: named.name }) };
  });
}

/**
 * The bundled opening entries. Continuations are worked out when read: their SAN needs the line
 * replayed, and doing that for every entry would slow down each process start.
 */
const ENTRIES: readonly OpeningEntry[] = ROWS.map(({ eco, name, line }) => ({
  eco,
  name,
  moves: line.split(' '),
  get continuations() { return continuationsOf(line); },
}));

// ---------------------------------------------------------------------------
// BundledOpeningDatabase
// ---------------------------------------------------------------------------

/**
 * The default `OpeningDatabase` implementation, backed by the bundled
 * curated dataset.
 */
export class BundledOpeningDatabase implements OpeningDatabase {
  private readonly entries: readonly OpeningEntry[];

  constructor(entries: readonly OpeningEntry[] = ENTRIES) {
    // Sort by move count descending so the longest match is found first.
    this.entries = [...entries].sort((a, b) => b.moves.length - a.moves.length);
  }

  lookup(moves: readonly MoveUci[]): OpeningLookupResult {
    if (moves.length === 0) {
      return { kind: 'notFound' };
    }

    // Find the deepest (longest) entry whose move sequence is a prefix
    // of the input.  The entry's moves must be fully covered by the input
    // (entry.moves.length <= input.length).  If the input is longer, the
    // game has gone out of book.
    for (const entry of this.entries) {
      const entryMoves = entry.moves;
      if (entryMoves.length > moves.length) {
        // Entry is longer than input — skip (input hasn't reached this depth).
        continue;
      }
      let matched = true;
      for (let i = 0; i < entryMoves.length; i++) {
        if (entryMoves[i] !== moves[i]) {
          matched = false;
          break;
        }
      }
      if (matched) {
        return {
          kind: 'found',
          entry,
          matchedMoves: entryMoves.length,
          outOfBook: moves.length > entryMoves.length,
        };
      }
    }

    return { kind: 'notFound' };
  }

  /** All entries in the database (for testing/inspection). */
  get allEntries(): readonly OpeningEntry[] {
    return this.entries;
  }
}
