import type { Route } from './router.js';

// A new route must make an explicit visibility decision before TypeScript will compile it.
const ROUTE_SURFACE_IDS: Readonly<Record<Route['name'], string | null>> = {
  lobby: 'lobby',
  puzzles: 'puzzle-trainer',
  'puzzle-library': 'puzzle-page',
  'puzzle-themes': 'puzzle-themes',
  'puzzle-run': 'puzzle-set',
  solo: 'solo',
  'rating-guess': 'rating-guess',
  analysis: 'analysis-page',
  mistakes: 'mistakes-page',
  game: 'game-main',
  profile: 'profile',
  leaderboard: 'leaderboard',
  tournaments: 'tournaments',
  tournament: 'tournament',
  search: 'search',
  messages: 'messages',
  conversation: 'conversation',
  teams: 'teams',
  team: 'team',
  forum: 'forum',
  thread: 'thread',
  courses: 'courses',
  course: 'course',
  lesson: 'lesson',
  watch: 'watch',
  insights: 'insights',
  training: 'training',
  broadcasts: 'broadcasts',
  broadcast: 'broadcast',
  'broadcast-game': 'broadcast-game',
  endgames: 'endgames',
  endgame: 'endgame-page',
  openings: 'openings',
  opening: 'opening-page',
  studies: 'studies',
  study: 'study',
  'study-chapter': 'study-chapter',
  'password-reset': 'password-reset',
  'email-verify': 'email-verify',
  // One surface serves all four documents; the mount renders the requested one into it.
  'public-document': 'public-document',
  'not-found': 'not-found',
};

const GAME_ONLY_CONTROL_IDS = ['flip', 'skip-board'] as const;

/**
 * Applies the appropriate visibility surface for the current route.
 *
 * @param doc - The document object to manipulate.
 * @param route - The active route to apply.
 */
export function applyRouteSurface(doc: Document, route: Route): void {
  const activeSurfaceId = ROUTE_SURFACE_IDS[route.name];
  const isGameRoute = route.name === 'game';
  // These boards use the same full-height screen.
  doc.body.classList.toggle('route-game', isGameRoute || ['analysis', 'mistakes', 'puzzles', 'puzzle-run', 'solo', 'rating-guess', 'endgame', 'opening', 'broadcast-game'].includes(route.name));

  for (const surfaceId of Object.values(ROUTE_SURFACE_IDS)) {
    if (surfaceId === null) continue;
    const surface = doc.getElementById(surfaceId);
    if (surface) surface.hidden = surfaceId !== activeSurfaceId;
  }

  for (const controlId of GAME_ONLY_CONTROL_IDS) {
    const control = doc.getElementById(controlId);
    if (control) control.hidden = !isGameRoute;
  }
}
