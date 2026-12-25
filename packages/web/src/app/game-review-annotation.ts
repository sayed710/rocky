import type { GameReviewClassification } from '../api/models.js';
import type { I18nManager } from '../i18n/manager.js';

export interface GameReviewAnnotation {
  readonly label: 'Brilliant' | 'Great' | 'Best move' | 'Excellent' | 'Good move' | 'Book' | 'Inaccuracy' | 'Mistake' | 'Miss' | 'Blunder' | 'Missed win' | 'Unrated';
  readonly symbol: '!!' | '!' | '★' | '✓' | '📖' | '?!' | '?' | '×' | '??' | '•';
  readonly tone: GameReviewClassification | 'neutral';
}

/**
 * The server owns the post-game policy. The browser only translates its closed classification into
 * a readable label and symbol, so one UI release cannot quietly redefine a brilliant move.
 */
export function gameReviewAnnotation(classification: string): GameReviewAnnotation {
  switch (classification) {
    case 'brilliant': return { label: 'Brilliant', symbol: '!!', tone: 'brilliant' };
    case 'great': return { label: 'Great', symbol: '!', tone: 'great' };
    case 'best': return { label: 'Best move', symbol: '★', tone: 'best' };
    case 'excellent': return { label: 'Excellent', symbol: '✓', tone: 'excellent' };
    case 'good': return { label: 'Good move', symbol: '✓', tone: 'good' };
    case 'book': return { label: 'Book', symbol: '📖', tone: 'book' };
    case 'inaccuracy': return { label: 'Inaccuracy', symbol: '?!', tone: 'inaccuracy' };
    case 'mistake': return { label: 'Mistake', symbol: '?', tone: 'mistake' };
    case 'miss': return { label: 'Miss', symbol: '×', tone: 'miss' };
    case 'blunder': return { label: 'Blunder', symbol: '??', tone: 'blunder' };
    case 'missed_win': return { label: 'Missed win', symbol: '×', tone: 'missed_win' };
    default: return { label: 'Unrated', symbol: '•', tone: 'neutral' };
  }
}

/** An annotation's label in the reader's language. */
export function gradeLabel(i18n: I18nManager, name: string): string {
  switch (name) {
    case 'Brilliant': return i18n.t('game.review.classification.brilliant');
    case 'Great': return i18n.t('game.review.classification.great');
    case 'Best': return i18n.t('game.review.classification.best');
    case 'Best move': return i18n.t('game.review.classification.bestMove');
    case 'Excellent': return i18n.t('game.review.classification.excellent');
    case 'Good': return i18n.t('game.review.classification.good');
    case 'Good move': return i18n.t('game.review.classification.goodMove');
    case 'Book': return i18n.t('game.review.classification.book');
    case 'Inaccuracy': return i18n.t('game.review.classification.inaccuracy');
    case 'Mistake': return i18n.t('game.review.classification.mistake');
    case 'Miss': return i18n.t('game.review.classification.miss');
    case 'Blunder': return i18n.t('game.review.classification.blunder');
    case 'Missed win': return i18n.t('game.review.classification.missedWin');
    default: return i18n.t('game.review.classification.unrated');
  }
}
