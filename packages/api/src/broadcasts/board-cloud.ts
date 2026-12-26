/**
 * The electronic boards of a tournament hall, read from where their maker publishes them (ADR-0200).
 *
 * An organiser's program sends every move the boards feel to LiveChess Cloud, which answers anybody who
 * knows the id of the tournament. Everything that comes back is somebody else's data: it is read field by field.
 */
import { Position } from '@chess-platform/core';

const LOOKUP = 'https://lookup.livechesscloud.com/meta/';
/** The only machines a looked-up address may point at. */
const POOL = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.livechesscloud\.com$/;
const TIMEOUT_MS = 10_000;
const MAX_BYTES = 4_000_000;
/** Longer than any real game or round; more than this is not a tournament. */
const MAX_PLIES = 600;
const MAX_PAIRINGS = 300;

export type GameResult = '1-0' | '0-1' | '1/2-1/2';
export interface CloudPlayer { readonly name: string; readonly title: string; readonly country: string }
export interface CloudTournament {
  readonly name: string;
  readonly place: string;
  /** Two letters, or empty. */
  readonly country: string;
  readonly pace: string;
  /** Boards in each round, and how many of them say they are being played. */
  readonly rounds: readonly { readonly boards: number; readonly live: number }[];
}
export interface CloudPairing { readonly white: CloudPlayer; readonly black: CloudPlayer; readonly result: GameResult | null; readonly live: boolean }
export interface CloudRound { readonly date: number | null; readonly pairings: readonly CloudPairing[] }
export interface CloudMove { readonly uci: string; readonly san: string; readonly fenBefore: string; readonly by: 'w' | 'b'; readonly clockMs: number | null; /** How long the move took. */ readonly spentMs: number | null }
export interface CloudGame {
  readonly live: boolean;
  readonly result: GameResult | null;
  readonly startedAt: number | null;
  readonly startFen: string;
  readonly fen: string;
  readonly moves: readonly CloudMove[];
  /** What the clocks showed at `at`, while the game is played. */
  readonly clock: { readonly w: number; readonly b: number; readonly at: number } | null;
}

/** The cloud has no such tournament, round or game. */
export class CloudMissing extends Error {}

type Raw = Readonly<Record<string, unknown>>;
const raw = (value: unknown): Raw => (value !== null && typeof value === 'object' ? value as Raw : {});
const list = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);
const text = (value: unknown, most = 120): string => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, most) : '');
const count = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0);
const RESULTS: Readonly<Record<string, GameResult>> = { '1-0': '1-0', '0-1': '0-1', '1/2-1/2': '1/2-1/2', WHITEWIN: '1-0', BLACKWIN: '0-1', DRAW: '1/2-1/2' };
const resultOf = (value: unknown): GameResult | null => RESULTS[text(value)] ?? null;

const siteOf = ({ protocol, host }: URL): string => `${protocol}//${host.replace(/^www\./, '')}`;
/**
 * Read a page of somebody else's website, with a limit on how long and how much. It may send us on `moves` times,
 * but only within its own site: any other address could be a machine of ours that only we can reach.
 */
export async function readPage(url: string, fetcher: typeof fetch, moves = 0): Promise<string> {
  const response = await fetcher(url, { redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS), headers: { Accept: 'application/json, text/html;q=0.9' } });
  const sent = response.status >= 300 && response.status < 400 ? response.headers.get('location') : null;
  if (sent !== null && moves > 0) {
    await response.body?.cancel();
    const next = new URL(sent, url);
    if (siteOf(next) !== siteOf(new URL(url))) throw new Error(`${new URL(url).host} sent us to another site`);
    return readPage(next.href, fetcher, moves - 1);
  }
  if (response.status === 404 || response.status === 410) { await response.body?.cancel(); throw new CloudMissing(url); }
  if (!response.ok || !response.body) { await response.body?.cancel(); throw new Error(`${new URL(url).host} answered ${response.status}`); }
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const part of response.body as unknown as AsyncIterable<Uint8Array>) {
    size += part.byteLength;
    // Leaving the loop closes the answer.
    if (size > MAX_BYTES) throw new Error(`${new URL(url).host} answered too much`);
    parts.push(part);
  }
  return Buffer.concat(parts).toString('utf8');
}

function playerOf(value: unknown): CloudPlayer {
  const player = raw(value), last = text(player['lname'], 60), first = [text(player['fname'], 60), text(player['mname'], 60)].filter(Boolean).join(' ');
  return { name: [last, first].filter(Boolean).join(', ') || '?', title: /^W?[GIFC]M$/.exec(text(player['title']).toUpperCase())?.[0] ?? '', country: /^[A-Z]{3}$/.exec(text(player['federation']))?.[0] ?? '' };
}

const PIECES: Readonly<Record<string, string>> = { K: 'k', Q: 'q', R: 'r', B: 'b', N: 'n' };
const SAN = /^(?:(O-O(?:-O)?)|([KQRBN])?([a-h])?([1-8])?x?([a-h][1-8])(?:=?([QRBN]))?)[+#]*$/;

/** Find the legal move a score sheet means. The boards write "Nf3", "exd5", "O-O" and "a1=Q+". */
export function moveFromSan(position: Position, san: string): { readonly uci: string; readonly next: Position; readonly san: string } | null {
  const read = SAN.exec(san.replaceAll('0', 'O'));
  if (!read) return null;
  const [, castles, piece, file, rank, to, promotion] = read;
  const fits = position.legalMoves().filter((move) => {
    const uci = position.toUci(move);
    if (move.castleRook !== undefined) return castles !== undefined && position.toSan(move).replace(/[+#]+$/, '') === castles;
    return castles === undefined && uci.slice(2, 4) === to && move.piece.toLowerCase() === (piece ? PIECES[piece] : 'p')
      && (!file || uci[0] === file) && (!rank || uci[1] === rank) && (uci[4] ?? '') === (promotion ?? '').toLowerCase();
  });
  if (fits.length !== 1) return null;
  const [move] = fits;
  return { uci: position.toUci(move!), san: position.toSan(move!), next: position.play(move!) };
}

/** "Nf3 925+3": the move, what the clock showed after it and how long it took. Either number may be missing. */
export function gameFrom(answer: unknown): CloudGame {
  const game = raw(answer), place = game['chess960'], clock = raw(game['clock']);
  const start = typeof place === 'number' && Number.isInteger(place) && place >= 0 && place < 960 && place !== 518 ? Position.chess960(place) : Position.initial();
  let position = start;
  const moves: CloudMove[] = [];
  for (const written of list(game['moves']).slice(0, MAX_PLIES)) {
    const [san = '', time = ''] = text(written).split(' ');
    const move = moveFromSan(position, san);
    // A board that misread a piece is corrected by hand later; until then the game is known up to here.
    if (!move) break;
    const left = /^\d+/.exec(time)?.[0], spent = /\+(\d+)$/.exec(time)?.[1];
    moves.push({ uci: move.uci, san: move.san, fenBefore: position.fen(), by: position.turn, clockMs: left === undefined ? null : Number(left) * 1000, spentMs: spent === undefined ? null : Number(spent) * 1000 });
    position = move.next;
  }
  const { white, black, time } = clock;
  return {
    live: game['live'] === true, result: resultOf(game['result']), startedAt: count(game['firstMove']) || null,
    startFen: start.fen(), fen: position.fen(), moves,
    clock: typeof white === 'number' && typeof black === 'number' && typeof time === 'number' ? { w: Math.max(0, white) * 1000, b: Math.max(0, black) * 1000, at: time } : null,
  };
}

/** The boards of every tournament that is published there. */
export class BoardCloud {
  private readonly hosts = new Map<string, string>();

  constructor(private readonly fetcher: typeof fetch = fetch) {}

  async tournament(id: string): Promise<CloudTournament> {
    const answer = raw(await this.ask(id, 'tournament.json'));
    return {
      name: text(answer['name']), place: text(answer['location'], 60), country: /^[A-Z]{2}$/.exec(text(answer['country']))?.[0] ?? '', pace: text(answer['timecontrol'], 80),
      rounds: list(answer['rounds']).slice(0, 100).map((round) => ({ boards: Math.min(MAX_PAIRINGS, count(raw(round)['count'])), live: count(raw(round)['live']) })),
    };
  }

  async round(id: string, round: number): Promise<CloudRound> {
    const answer = raw(await this.ask(id, `round-${round}/index.json`)), date = Date.parse(text(answer['date']));
    return {
      date: Number.isNaN(date) ? null : date,
      pairings: list(answer['pairings']).slice(0, MAX_PAIRINGS).map((one) => {
        const pairing = raw(one);
        return { white: playerOf(pairing['white']), black: playerOf(pairing['black']), result: resultOf(pairing['result']), live: pairing['live'] === true };
      }),
    };
  }

  async game(id: string, round: number, board: number): Promise<CloudGame> {
    return gameFrom(await this.ask(id, `round-${round}/game-${board}.json`));
  }

  private async host(id: string): Promise<string> {
    const known = this.hosts.get(id);
    if (known) return known;
    const host = text(raw(JSON.parse(await readPage(LOOKUP + id, this.fetcher)))['host']);
    if (!POOL.test(host)) throw new CloudMissing(id);
    if (this.hosts.size >= 5000) this.hosts.clear();
    this.hosts.set(id, host);
    return host;
  }

  private async ask(id: string, file: string): Promise<unknown> {
    return JSON.parse(await readPage(`https://${await this.host(id)}/get/${id}/${file}`, this.fetcher));
  }
}
