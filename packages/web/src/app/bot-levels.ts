/** The computer opponents: which engine, how strong, and what to call them. */
import { ENGINE_BOT_USER_IDS } from '@chess-platform/game';
import type { AnalysisEngine, BotLevel, GameSummary } from '../api/models.js';
import type { I18n } from '../i18n/index.js';

export const BOT_ENGINES = ['stockfish', 'leela'] as const satisfies readonly AnalysisEngine[];
export const BOT_STEPS = ['1', '2', '3', '4', '5', '6', '7', '8'] as const;
export type BotStep = typeof BOT_STEPS[number];
export const DEFAULT_BOT_STEP: BotStep = '3';

export const ENGINE_NAMES = { stockfish: 'Stockfish', leela: 'Leela' } as const satisfies Record<AnalysisEngine, string>;

/** The level an engine account plays at, or `undefined` for a person. */
export function botLevelOf(userId: string): BotLevel | undefined {
  return (Object.keys(ENGINE_BOT_USER_IDS) as BotLevel[]).find((level) => ENGINE_BOT_USER_IDS[level] === userId);
}

/** "Stockfish level 3". The three older accounts, still in finished games, keep their own names. */
export function botName(level: BotLevel, i18n: I18n): string {
  if (level === 'novice' || level === 'club' || level === 'master') {
    return `${i18n.t('game.presence.computer')} · ${i18n.t(`bot.level.${level}`)}`;
  }
  const [engine, step] = level.split('-') as [AnalysisEngine, BotStep];
  return i18n.t('bot.levelDesc', { engine: ENGINE_NAMES[engine], level: step });
}

/** What to call one seat of a game: an engine by its level, a person by name, null when nobody can say. */
export function seatName(game: GameSummary, side: 'white' | 'black', i18n: I18n): string | null {
  const level = botLevelOf(game[`${side}Id`] ?? '');
  return level ? botName(level, i18n) : game[`${side}Handle`] ?? null;
}
