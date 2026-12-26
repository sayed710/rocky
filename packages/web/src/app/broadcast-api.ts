/** Tournaments played on real boards, followed through our own server (ADR-0200). */
import type { BroadcastsApi } from '../api/broadcasts.js';
import type { BroadcastGame, BroadcastPlayer, BroadcastRoundPage } from '../api/models.js';

export const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const TOURNAMENT = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
/** A tournament, or a tournament and the number of one of its rounds. */
export const isRoundId = (text: string): boolean => new RegExp(`^${TOURNAMENT}(?:-[1-9]\\d?)?$`).test(text);
/** A board is known by its number in the round. */
export const isBoardId = (text: string): boolean => /^[1-9]\d{0,2}$/.test(text);
/** The tournament a pasted link of the electronic boards points at. */
export const linkedTournament = (text: string): string | null => new RegExp(TOURNAMENT).exec(text.toLowerCase())?.[0] ?? null;
export const broadcastPath = (roundId: string, gameId = ''): string => `/broadcasts/${roundId}${gameId && `/${gameId}`}`;
/** What went wrong, by the number the server answered with; 0 when it did not. */
export const statusOf = (error: unknown): number => Number((error as { status?: unknown } | null)?.status) || 0;

export interface Standing { readonly player: BroadcastPlayer; readonly points: number; readonly played: number }

/** Points over the games given: one for a win, half for a draw. Unfinished games count for nobody. */
export function standings(games: readonly BroadcastGame[]): Standing[] {
  const table = new Map<string, Standing>();
  for (const { white, black, result } of games) {
    if (!result) continue;
    for (const [player, points] of [[white, result === '1-0' ? 1 : result === '0-1' ? 0 : 0.5], [black, result === '0-1' ? 1 : result === '1-0' ? 0 : 0.5]] as const) {
      if (player.name === '?') continue;
      const before = table.get(player.name);
      table.set(player.name, { player, points: (before?.points ?? 0) + points, played: (before?.played ?? 0) + 1 });
    }
  }
  return [...table.values()].sort((a, b) => b.points - a.points || a.played - b.played || a.player.name.localeCompare(b.player.name));
}

const LIVE_MS = 10_000;
const QUIET_MS = 60_000;

/** Ask about a round again and again while it is worth it: often while it is played, now and then before it, never after it. */
export function followRound(win: Window, api: BroadcastsApi, roundId: string, heard: (page: BroadcastRoundPage) => void, failed: (error: unknown) => void): () => void {
  // Of a tournament, the round that is found first is followed to its end.
  let asked = roundId, timer = 0, stopped = false, over = false, asking = false;
  async function look(): Promise<void> {
    win.clearTimeout(timer);
    if (stopped || over || asking || win.document.visibilityState === 'hidden') return;
    asking = true;
    let wait = QUIET_MS;
    try {
      const page = await api.round(asked);
      if (stopped) return;
      asked = page.round.id;
      over = page.round.state === 'over';
      if (page.round.state === 'live') wait = LIVE_MS;
      heard(page);
    } catch (error) {
      if (stopped) return;
      failed(error);
      const status = statusOf(error);
      if (status === 404) over = true;
      else if (status !== 429) wait = LIVE_MS;
    } finally { asking = false; }
    if (!over) timer = win.setTimeout(() => void look(), wait);
  }
  const seen = (): void => void look();
  win.document.addEventListener('visibilitychange', seen);
  void look();
  return () => {
    stopped = true;
    win.clearTimeout(timer);
    win.document.removeEventListener('visibilitychange', seen);
  };
}
