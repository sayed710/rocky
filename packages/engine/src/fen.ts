/**
 * FEN validation seam. Engines process untrusted FENs; a malformed or hostile string
 * must never reach a native process. This is a *structural* (defense-in-depth) check
 * at the bridge boundary — the authoritative legality check is `@chess-platform/core`,
 * which the deployable service injects as a {@link FenValidator} at its composition root.
 *
 * The shipped {@link StructuralFenValidator} is a real validator (not a stub): it bounds
 * length, enforces a strict character allowlist, and checks the board/side-to-move shape,
 * while staying tolerant of variant extensions (Crazyhouse pockets `[...]`/`~`,
 * Three-Check counters, etc.) so it never rejects a legal variant position.
 */
import { InvalidFenError } from './errors.js';

export interface FenValidator {
  /** Throws {@link InvalidFenError} if `fen` is not structurally acceptable for `variant`. */
  validate(fen: string, variant: string): void;
}

const MAX_FEN_LENGTH = 200;
// Pieces, rank separators, counts, side, castling, en-passant squares, and the
// variant extension characters `[` `]` `~` (Crazyhouse) and `+` (Three-Check / promoted).
const ALLOWED = /^[pnbrqkPNBRQK1-8/wbKQkqA-Ha-h0-9\-~+[\] ]+$/;

/** The rule sets Stockfish itself plays; every other variant goes to Fairy-Stockfish. */
const STOCKFISH_VARIANTS: ReadonlySet<string> = new Set(['standard', 'chess', 'chess960']);
/** Stockfish's own limits (`Position::set`, release `sf_19`). */
const MAX_HALFMOVE_CLOCK = 32_767;
const MAX_FULLMOVE_NUMBER = 100_000;

/**
 * Whether Stockfish 19 plays this position.
 *
 * Older releases searched an impossible position anyway. This one prints `CRITICAL ERROR` and ends
 * its process, and the pool counts a lost process as an engine failure: a handful of requests for
 * one bad position would open the breaker and stop analysis for everybody. So the position is turned
 * away here, where every caller of the engine passes. See ADR-0193.
 *
 * Whether the side that just moved is in check needs move rules, and stays with the authoritative
 * validator.
 */
function stockfishPlays(fields: readonly string[]): boolean {
  const [board = '', side, castling = '-', enPassant = '-', halfmove = '0', fullmove = '1'] = fields;
  const ranks = board.split('/');
  return ranks.length === 8
    && ranks.every((rank) => /^[pnbrqkPNBRQK1-8]+$/.test(rank) && squaresIn(rank) === 8)
    && !/p/i.test(`${ranks[0]}${ranks[7]}`)
    && ['PNBRQK', 'pnbrqk'].every((letters) => isPossibleArmy(board, letters))
    && /^(?:-|[KQA-Hkqa-h]{1,4})$/.test(castling)
    && (enPassant === '-' || (side === 'w' ? /^[a-h]6$/ : /^[a-h]3$/).test(enPassant))
    && isCounter(halfmove, MAX_HALFMOVE_CLOCK)
    && isCounter(fullmove, MAX_FULLMOVE_NUMBER);
}

/** One king, and no more extra pieces than there are missing pawns to have become them. */
function isPossibleArmy(board: string, letters: string): boolean {
  const [pawns, knights, bishops, rooks, queens, kings] = [...letters].map((piece) => board.split(piece).length - 1);
  const promoted = Math.max(knights - 2, 0) + Math.max(bishops - 2, 0) + Math.max(rooks - 2, 0) + Math.max(queens - 1, 0);
  return kings === 1 && pawns + promoted <= 8;
}

function squaresIn(rank: string): number {
  return [...rank].reduce((squares, ch) => squares + (Number(ch) || 1), 0);
}

function isCounter(text: string, max: number): boolean {
  return /^\d+$/.test(text) && Number(text) <= max;
}

export class StructuralFenValidator implements FenValidator {
  validate(fen: string, variant: string): void {
    if (typeof fen !== 'string' || fen.length === 0) {
      throw new InvalidFenError('FEN must be a non-empty string.');
    }
    if (fen.length > MAX_FEN_LENGTH) {
      throw new InvalidFenError(`FEN exceeds ${MAX_FEN_LENGTH} characters.`);
    }
    if (fen !== fen.trim()) {
      throw new InvalidFenError('FEN must not have leading or trailing whitespace.');
    }
    if (!ALLOWED.test(fen)) {
      throw new InvalidFenError('FEN contains characters outside the allowed set.');
    }

    const fields = fen.split(' ');
    if (fields.length < 2) {
      throw new InvalidFenError('FEN must contain at least a board and a side-to-move field.');
    }

    const [placementField, side] = fields;
    this.validatePlacement(placementField);

    if (side !== 'w' && side !== 'b') {
      throw new InvalidFenError('Side to move must be "w" or "b".');
    }

    // Remaining fields (castling, en passant, clocks, variant counters) are optional and
    // already constrained by the allowlist; the authoritative validator refines them.
    if (STOCKFISH_VARIANTS.has(variant) && !stockfishPlays(fields)) {
      throw new InvalidFenError('Invalid FEN position.');
    }
  }

  private validatePlacement(placement: string): void {
    // Strip a trailing Crazyhouse pocket, e.g. "....[PPnn]" or a "/pocket" segment.
    const board = placement.replace(/\[[^\]]*\]$/, '');
    const ranks = board.split('/');
    if (ranks.length < 2 || ranks.length > 12) {
      throw new InvalidFenError('FEN board must have between 2 and 12 ranks.');
    }
    for (const rank of ranks) {
      if (rank.length === 0) {
        throw new InvalidFenError('FEN board contains an empty rank.');
      }
      let squares = 0;
      for (const ch of rank) {
        if (ch >= '1' && ch <= '9') {
          squares += ch.charCodeAt(0) - '0'.charCodeAt(0);
        } else if (/[pnbrqkPNBRQK]/.test(ch)) {
          squares += 1;
        } else if (ch === '~' || ch === '+') {
          // Promotion/marker suffix on the preceding piece — not its own square.
          continue;
        } else {
          throw new InvalidFenError(`Illegal character "${ch}" in board rank.`);
        }
      }
      if (squares < 1 || squares > 16) {
        throw new InvalidFenError('FEN rank describes an implausible number of squares.');
      }
    }
  }
}

/** A shared instance; the validator is stateless and safe to reuse. */
export const structuralFenValidator: FenValidator = new StructuralFenValidator();
