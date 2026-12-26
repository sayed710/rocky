/** Exact results of positions with at most seven pieces, from the public tablebase Lichess runs (ADR-0184). */
export type Outcome = 'win' | 'draw' | 'loss';
export interface TableMove {
  readonly uci: string;
  readonly san: string;
  /** For the side that plays the move. */
  readonly outcome: Outcome;
  /** Moves until mate with best play, counting this one. Null when nobody mates or the table does not say. */
  readonly mate: number | null;
  /** The fifty-move rule may still make a draw of it; the table cannot tell. */
  readonly unsure?: true;
}
export interface TableAnswer {
  /** For the side to move. */
  readonly outcome: Outcome;
  readonly mate: number | null;
  readonly unsure?: true;
  /** Best first; for the losing side that is the longest defence. */
  readonly moves: readonly TableMove[];
}

const PIECES = 7;
const TIMEOUT_MS = 10_000;
/** The server refuses a player who asks too fast; the question is put once more after this. */
const AGAIN_MS = 2500;
const TOO_MANY = 429;
const KEPT = 400;

interface Entry { readonly category?: string; readonly dtm?: number | null }
interface Reply extends Entry { readonly moves?: readonly (Entry & { readonly uci: string; readonly san: string })[] }

/** A win the fifty-move rule spoils is a draw. "Unknown" and the like give null. */
function outcomeOf(category: string | undefined): Outcome | null {
  switch (category) {
    case 'win': case 'syzygy-win': case 'maybe-win': return 'win';
    case 'loss': case 'syzygy-loss': case 'maybe-loss': return 'loss';
    case 'draw': case 'cursed-win': case 'blessed-loss': return 'draw';
    default: return null;
  }
}
const UNSURE: ReadonlySet<string | undefined> = new Set(['maybe-win', 'maybe-loss']);
const FLIPPED: Readonly<Record<Outcome, Outcome>> = { win: 'loss', draw: 'draw', loss: 'win' };

export function tableAnswer(reply: Reply): TableAnswer {
  const outcome = outcomeOf(reply.category);
  if (!outcome) throw new Error('The tablebase does not know this position');
  const unsure = UNSURE.has(reply.category);
  return {
    outcome,
    mate: outcome !== 'draw' && !unsure && reply.dtm ? Math.ceil(Math.abs(reply.dtm) / 2) : null,
    ...(unsure ? { unsure } : {}),
    moves: (reply.moves ?? []).flatMap(({ uci, san, category, dtm }) => {
      const after = outcomeOf(category), maybe = UNSURE.has(category);
      if (!after) return [];
      const mate = after !== 'draw' && !maybe && typeof dtm === 'number' ? Math.ceil((Math.abs(dtm) + 1) / 2) : null;
      return [{ uci, san, outcome: FLIPPED[after], mate, ...(maybe ? { unsure: maybe } : {}) }];
    }),
  };
}

/** Few enough pieces, and nobody may castle any more. */
export function inTablebase(fen: string): boolean {
  const [pieces = '', , castling] = fen.split(' ');
  return castling === '-' && pieces.replace(/[^a-z]/gi, '').length <= PIECES;
}

const answers = new Map<string, Promise<TableAnswer>>();

/** Every position is asked for once. A failed question may be asked again. */
export function askTablebase(fen: string): Promise<TableAnswer> {
  const known = answers.get(fen);
  if (known) return known;
  const put = (): Promise<Response> => fetch(`https://tablebase.lichess.ovh/standard?fen=${encodeURIComponent(fen)}`,
    { credentials: 'omit', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(TIMEOUT_MS) });
  const asked = put()
    .then((response) => (response.status === TOO_MANY ? new Promise((done) => { setTimeout(done, AGAIN_MS); }).then(put) : response))
    .then(async (response) => {
      if (!response.ok) throw new Error(`Tablebase answered ${response.status}`);
      return tableAnswer(await response.json() as Reply);
    });
  if (answers.size >= KEPT) answers.clear();
  answers.set(fen, asked);
  asked.catch(() => answers.delete(fen));
  return asked;
}
