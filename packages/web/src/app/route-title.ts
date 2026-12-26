import type { I18n } from '../i18n/manager.js';
import type { MessageKey } from '../i18n/catalog/index.js';
import type { Route } from './router.js';

/** What a tab, a bookmark and a search result call each page. Null where the page names itself. */
const TITLES: Readonly<Record<Route['name'], MessageKey | null>> = {
  lobby: 'lobby.title',
  puzzles: 'learning.puzzles.title',
  'puzzle-library': null,
  'puzzle-themes': 'learning.themes.title',
  'puzzle-run': null,
  solo: 'learning.solo.title',
  'rating-guess': 'learning.ratingGuess.title',
  analysis: 'game.analysis.page',
  mistakes: 'learning.mistakes.title',
  game: 'game.page',
  profile: 'profile.title',
  leaderboard: 'leaderboard.title',
  tournaments: 'tournaments.title',
  tournament: 'tournaments.title',
  search: 'search.title',
  messages: 'community.messages.title',
  conversation: 'community.messages.title',
  teams: 'community.teams.title',
  team: 'community.teams.title',
  forum: 'community.forum.title',
  thread: 'community.forum.title',
  courses: 'learning.courses.title',
  course: 'learning.courses.title',
  lesson: 'learning.courses.title',
  watch: 'watch.title',
  insights: 'insights.title',
  training: 'training.title',
  broadcasts: 'broadcasts.title',
  broadcast: 'broadcasts.title',
  'broadcast-game': 'broadcasts.title',
  endgames: 'learning.endgames.title',
  endgame: 'learning.endgames.title',
  openings: 'learning.openings.title',
  opening: 'learning.openings.title',
  studies: 'learning.studies.title',
  study: 'learning.studies.title',
  'study-chapter': 'learning.studies.title',
  'password-reset': 'passwordRecovery.heading',
  'email-verify': 'emailVerification.heading',
  'public-document': null,
  'not-found': 'shell.notFound.title',
};

/** Keep the document title on the route shown, in the language shown. */
export function titleRoute(doc: Document, i18n: I18n, route: Route): () => void {
  const key = TITLES[route.name];
  if (key === null) return () => {};
  const update = () => {
    const page = route.name === 'profile' && route.handle !== null ? route.handle : i18n.t(key);
    doc.title = i18n.t('publicDocument.documentTitle', { page, brand: i18n.t('shell.brand') });
  };
  update();
  return i18n.onLocaleChange(update);
}
