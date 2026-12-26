/**
 * Client-side router — a pure, DOM-free path matcher for the Rookzen SPA.
 *
 * Parses the URL pathname into a typed route, and provides a `navigate`
 * function that updates the URL via `history.pushState` (injectable for
 * tests). The router does not touch the DOM; the bootstrap layer reads the
 * route and mounts the appropriate view.
 *
 * Supported routes:
 * - `/` → lobby
 * - `/game/{id}` → game view
 * - `/analysis` → free analysis board (optional ?game=&ply=&flip= or ?fen=)
 * - `/profile` → profile (future)
 * - `/profile/{handle}` → profile for a specific user (future)
 * - `/leaderboard` → variant leaderboard
 * - `/tournaments` → tournaments list
 * - `/tournaments/{id}` → tournament detail
 * - `/watch` → the games being played now
 * - `/puzzles/streak`, `/puzzles/missed`, `/puzzles/themes/:theme` → puzzles without a rating
 * - `/solo`, `/solo/today`, `/solo/rush` → solo chess
 * - `/guess-the-rating` → how strong are the players of a real game
 * - `/puzzles/themes` → every theme, and how the player does in it
 * - `/training` → today's training
 * - `/insights` → what a player's own games say about them
 * - `/broadcasts`, `/broadcasts/{round}`, `/broadcasts/{round}/{game}` → real tournaments, a round, one of its games
 * - `/endgames`, `/endgames/{id}` → endgames to practise, and one of them
 * - `/openings`, `/openings/{id}` → openings to learn, and one of them
 * - `/search` → search
 * - `/password-reset` → password recovery form (optional ?token=...)
 * - `/email-verify` → email verification (optional ?token=...)
 * - `/privacy`, `/terms`, `/fair-play`, `/about` → public documents (exact paths only)
 */

import { broadcastPath, isBoardId, isRoundId } from './broadcast-api.js';
import { isTheme } from './puzzle-library.js';
import type { PuzzleSet } from './puzzle-run.js';
import { SOLO_MODES, soloPath, type SoloMode } from './solo-chess.js';
import { ENDGAMES } from './endgame-catalog.js';
import { OPENINGS } from './opening-catalog.js';

/**
 * Public, unauthenticated document pages. Each id is also its exact path segment, so parsing and
 * serializing are the same lookup and stay symmetric by construction.
 */
export const PUBLIC_DOCUMENT_IDS = ['privacy', 'terms', 'fair-play', 'about'] as const;
export type PublicDocumentId = (typeof PUBLIC_DOCUMENT_IDS)[number];

function isPublicDocumentId(segment: string): segment is PublicDocumentId {
  return (PUBLIC_DOCUMENT_IDS as readonly string[]).includes(segment);
}

export type Route =
  | { readonly name: 'lobby' }
  | { readonly name: 'puzzles' }
  | { readonly name: 'puzzle-library' }
  | { readonly name: 'puzzle-themes' }
  | ({ readonly name: 'puzzle-run' } & PuzzleSet)
  | { readonly name: 'solo'; readonly mode: SoloMode }
  | { readonly name: 'rating-guess' }
  | { readonly name: 'analysis' }
  | { readonly name: 'mistakes' }
  | { readonly name: 'game'; readonly gameId: string }
  | { readonly name: 'profile'; readonly handle: string | null }
  | { readonly name: 'leaderboard' }
  | { readonly name: 'tournaments' }
  | { readonly name: 'tournament'; readonly id: string }
  | { readonly name: 'search' }
  | { readonly name: 'messages' }
  | { readonly name: 'conversation'; readonly id: string }
  | { readonly name: 'teams' }
  | { readonly name: 'team'; readonly slug: string }
  | { readonly name: 'forum'; readonly slug: string }
  | { readonly name: 'thread'; readonly slug: string; readonly threadId: string }
  | { readonly name: 'courses' }
  | { readonly name: 'course'; readonly slug: string }
  | { readonly name: 'lesson'; readonly id: string }
  | { readonly name: 'watch' }
  | { readonly name: 'insights' }
  | { readonly name: 'training' }
  | { readonly name: 'broadcasts' }
  | { readonly name: 'broadcast'; readonly roundId: string }
  | { readonly name: 'broadcast-game'; readonly roundId: string; readonly gameId: string }
  | { readonly name: 'endgames' }
  | { readonly name: 'endgame'; readonly id: string }
  | { readonly name: 'openings' }
  | { readonly name: 'opening'; readonly id: string }
  | { readonly name: 'studies' }
  | { readonly name: 'study'; readonly id: string }
  | { readonly name: 'study-chapter'; readonly id: string; readonly chapterId: string }
  | { readonly name: 'password-reset' }
  | { readonly name: 'email-verify' }
  | { readonly name: 'public-document'; readonly document: PublicDocumentId }
  | { readonly name: 'not-found' };

/** Parse a URL pathname into a typed route. */
export function parseRoute(pathname: string): Route {
  const [pathOnly] = pathname.split('?');
  const segments = (pathOnly ?? '').split('/').filter(Boolean);
  if (segments.length === 1 && segments[0] === 'puzzles') return { name: 'puzzles' };
  if (segments.length === 2 && segments[0] === 'puzzles' && segments[1] === 'library') return { name: 'puzzle-library' };
  if (segments[0] === 'puzzles') {
    const [, of, theme] = segments;
    if (segments.length === 2 && (of === 'streak' || of === 'missed')) return { name: 'puzzle-run', of };
    if (of !== 'themes' || segments.length > 3) return { name: 'not-found' };
    if (theme === undefined) return { name: 'puzzle-themes' };
    return isTheme(theme) ? { name: 'puzzle-run', of: 'theme', theme } : { name: 'not-found' };
  }
  if (segments[0] === 'solo') {
    const mode = SOLO_MODES.find((one) => soloPath(one) === `/${segments.join('/')}`);
    return mode ? { name: 'solo', mode } : { name: 'not-found' };
  }
  if (segments.length === 1 && segments[0] === 'guess-the-rating') return { name: 'rating-guess' };
  if (segments.length === 1 && segments[0] === 'analysis') return { name: 'analysis' };
  if (segments.length === 1 && segments[0] === 'mistakes') return { name: 'mistakes' };
  if (segments.length === 0) return { name: 'lobby' };
  if (segments[0] === 'game') {
    return segments.length === 2
      ? { name: 'game', gameId: decodeSegment(segments[1]!) }
      : { name: 'not-found' };
  }
  if (segments[0] === 'profile') {
    if (segments.length === 1) return { name: 'profile', handle: null };
    return segments.length === 2
      ? { name: 'profile', handle: decodeSegment(segments[1]!) }
      : { name: 'not-found' };
  }
  if (segments[0] === 'password-reset') {
    return segments.length === 1 ? { name: 'password-reset' } : { name: 'not-found' };
  }
  if (segments[0] === 'email-verify') {
    return segments.length === 1 ? { name: 'email-verify' } : { name: 'not-found' };
  }
  const head = segments[0]!;
  if (isPublicDocumentId(head)) {
    return segments.length === 1 ? { name: 'public-document', document: head } : { name: 'not-found' };
  }
  if (segments[0] === 'leaderboard') {
    if (segments.length === 1) return { name: 'leaderboard' };
    return { name: 'not-found' };
  }
  if (segments[0] === 'tournaments') {
    if (segments.length === 1) return { name: 'tournaments' };
    return segments.length === 2
      ? { name: 'tournament', id: decodeSegment(segments[1]!) }
      : { name: 'not-found' };
  }
  if (segments[0] === 'search') {
    return segments.length === 1 ? { name: 'search' } : { name: 'not-found' };
  }
  if (segments[0] === 'messages') {
    if (segments.length === 1) return { name: 'messages' };
    return segments.length === 2
      ? { name: 'conversation', id: decodeSegment(segments[1]!) }
      : { name: 'not-found' };
  }
  if (segments[0] === 'courses') {
    if (segments.length === 1) return { name: 'courses' };
    return segments.length === 2
      ? { name: 'course', slug: decodeSegment(segments[1]!) }
      : { name: 'not-found' };
  }
  if (segments[0] === 'watch' && segments.length === 1) return { name: 'watch' };
  if (segments[0] === 'insights') return { name: segments.length === 1 ? 'insights' : 'not-found' };
  if (segments[0] === 'training') return { name: segments.length === 1 ? 'training' : 'not-found' };
  if (segments[0] === 'broadcasts') {
    const [, roundId, gameId] = segments;
    if (roundId === undefined) return { name: 'broadcasts' };
    if (segments.length > 3 || !isRoundId(roundId) || (gameId !== undefined && !isBoardId(gameId))) return { name: 'not-found' };
    return gameId === undefined ? { name: 'broadcast', roundId } : { name: 'broadcast-game', roundId, gameId };
  }
  if (segments[0] === 'endgames') {
    if (segments.length === 1) return { name: 'endgames' };
    const endgame = segments.length === 2 && ENDGAMES.find(({ id }) => id === segments[1]);
    return endgame ? { name: 'endgame', id: endgame.id } : { name: 'not-found' };
  }
  if (segments[0] === 'openings') {
    if (segments.length === 1) return { name: 'openings' };
    const opening = segments.length === 2 && OPENINGS.find(({ id }) => id === segments[1]);
    return opening ? { name: 'opening', id: opening.id } : { name: 'not-found' };
  }
  if (segments[0] === 'lessons') {
    if (segments.length === 2) {
      return { name: 'lesson', id: decodeSegment(segments[1]!) };
    }
    return { name: 'not-found' };
  }
  if (segments[0] === 'studies') {
    if (segments.length === 1) return { name: 'studies' };
    const id = decodeSegment(segments[1]!);
    if (segments.length === 2) return { name: 'study', id };
    if (segments.length === 4 && segments[2] === 'chapters') {
      return { name: 'study-chapter', id, chapterId: decodeSegment(segments[3]!) };
    }
    return { name: 'not-found' };
  }
  if (segments[0] === 'teams') {
    if (segments.length === 1) return { name: 'teams' };
    const slug = decodeSegment(segments[1]!);
    if (segments.length === 2) return { name: 'team', slug };
    // The forum is nested under its team, mirroring the API. Anything else under a team slug is
    // not a route we serve — say so rather than falling through to the team page.
    if (segments[2] === 'forum') {
      if (segments.length === 3) return { name: 'forum', slug };
      if (segments.length === 4) return { name: 'thread', slug, threadId: decodeSegment(segments[3]!) };
    }
    return { name: 'not-found' };
  }
  return { name: 'not-found' };
}

/** Decode a single path segment, tolerating malformed input. */
function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/** Serialize a route back to a URL pathname. */
export function routeToPath(route: Route): string {
  switch (route.name) {
    case 'puzzles': return '/puzzles';
    case 'puzzle-library': return '/puzzles/library';
    case 'solo': return soloPath(route.mode);
    case 'rating-guess': return '/guess-the-rating';
    case 'puzzle-themes': return '/puzzles/themes';
    case 'puzzle-run': return route.of === 'theme' ? `/puzzles/themes/${route.theme}` : `/puzzles/${route.of}`;
    case 'analysis': return '/analysis';
    case 'mistakes': return '/mistakes';
    case 'lobby':
      return '/';
    case 'game':
      return `/game/${route.gameId}`;
    case 'profile':
      return route.handle !== null ? `/profile/${route.handle}` : '/profile';
    case 'leaderboard':
      return '/leaderboard';
    case 'tournaments':
      return '/tournaments';
    case 'tournament':
      return `/tournaments/${route.id}`;
    case 'search':
      return '/search';
    case 'messages':
      return '/messages';
    case 'conversation':
      return `/messages/${route.id}`;
    case 'teams':
      return '/teams';
    case 'team':
      return `/teams/${route.slug}`;
    case 'forum':
      return `/teams/${route.slug}/forum`;
    case 'thread':
      return `/teams/${route.slug}/forum/${route.threadId}`;
    case 'courses':
      return '/courses';
    case 'course':
      return `/courses/${route.slug}`;
    case 'lesson':
      return `/lessons/${route.id}`;
    case 'watch':
      return '/watch';
    case 'insights':
      return '/insights';
    case 'training':
      return '/training';
    case 'broadcasts':
      return '/broadcasts';
    case 'broadcast':
      return broadcastPath(route.roundId);
    case 'broadcast-game':
      return broadcastPath(route.roundId, route.gameId);
    case 'endgames':
      return '/endgames';
    case 'endgame':
      return `/endgames/${encodeURIComponent(route.id)}`;
    case 'openings':
      return '/openings';
    case 'opening':
      return `/openings/${encodeURIComponent(route.id)}`;
    case 'studies':
      return '/studies';
    case 'study':
      return `/studies/${route.id}`;
    case 'study-chapter':
      return `/studies/${route.id}/chapters/${route.chapterId}`;
    case 'password-reset':
      return '/password-reset';
    case 'email-verify':
      return '/email-verify';
    case 'public-document':
      return `/${route.document}`;
    case 'not-found':
      return '/not-found';
  }
}

/** The analysis board at one position: a move of a finished game, or any FEN. */
export function analysisPath(start: { game?: string; ply?: number; fen?: string; variant?: string; flipped?: boolean }): string {
  const query = new URLSearchParams();
  if (start.game) query.set('game', start.game);
  if (start.ply) query.set('ply', String(start.ply));
  if (start.fen) query.set('fen', start.fen);
  if (start.fen && start.variant && start.variant !== 'standard') query.set('variant', start.variant);
  if (start.flipped) query.set('flip', '1');
  const text = query.toString();
  return text ? `/analysis?${text}` : '/analysis';
}

/** Injectable history-like seam (for tests). */
export interface HistoryLike {
  pushState(data: unknown, title: string, url: string): void;
}

/** Navigate to a route by updating the URL. */
export function navigate(route: Route, hist?: HistoryLike): void {
  const path = routeToPath(route);
  const h = hist ?? (typeof globalThis !== 'undefined' && typeof globalThis.history !== 'undefined'
    ? (globalThis.history as unknown as HistoryLike)
    : undefined);
  h?.pushState(null, '', path);
}

/** Open a page of the site from code, as a link to it would. `state` is what the new history entry remembers. */
export function goTo(win: Window, path: string, state: unknown = null): void {
  win.history.pushState(state, '', path);
  win.dispatchEvent(new PopStateEvent('popstate'));
}
