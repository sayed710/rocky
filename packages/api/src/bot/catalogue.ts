/**
 * @packageDocumentation
 * The engine bot catalogue: single source of truth for bot accounts, levels, and playing strengths.
 */

import type { AnalysisLimits, StrengthSpec } from '@chess-platform/engine';
import { ENGINE_BOT_USER_IDS } from '@chess-platform/game';

export type BotLevel = keyof typeof ENGINE_BOT_USER_IDS;

export interface BotAccount {
  readonly level: BotLevel;
  readonly userId: string;
  readonly handle: string;
  readonly strength: StrengthSpec;
  /** How far it looks. Without it, the gateway's usual thinking time. */
  readonly limits?: AnalysisLimits;
  /** Played by Leela rather than by the usual engine. */
  readonly leela?: true;
}

/** `Skill Level`, depth and milliseconds, from 1 to 8. Each level beat the one before it over 10 to 40 games. */
const STOCKFISH_LEVELS = [
  [0, 1, 50], [2, 2, 100], [4, 4, 150], [7, 5, 200], [10, 7, 300], [13, 9, 400], [16, 12, 500], [20, 22, 1000],
] as const;

/**
 * Nodes, `Temperature` and `PolicyTemperature`, from 1 to 8. Even one look at the board makes Leela
 * a strong player, so the lower levels choose among more moves, and more loosely, instead of looking less.
 */
const LEELA_LEVELS = [
  [40, 3, 6], [40, 1.9, 4.8], [40, 1.3, 3.6], [40, 1, 2.9], [40, 0.8, 2.3], [40, 0.62, 1.85], [40, 0.45, 1.5], [100_000, 0, 1.359],
] as const;

const STEPS = [1, 2, 3, 4, 5, 6, 7, 8] as const;

export const BOT_ACCOUNTS: readonly BotAccount[] = [
  {
    level: 'novice',
    userId: ENGINE_BOT_USER_IDS.novice,
    handle: 'gambit-novice',
    strength: { elo: 1350 },
  },
  {
    level: 'club',
    userId: ENGINE_BOT_USER_IDS.club,
    handle: 'gambit-club',
    strength: { elo: 1750 },
  },
  {
    level: 'master',
    userId: ENGINE_BOT_USER_IDS.master,
    handle: 'gambit-master',
    strength: { elo: 2200 },
  },
  ...STEPS.map((step): BotAccount => {
    const [skill, depth, timeMs] = STOCKFISH_LEVELS[step - 1]!;
    return {
      level: `stockfish-${step}`,
      userId: ENGINE_BOT_USER_IDS[`stockfish-${step}`],
      handle: `gambit-stockfish-${step}`,
      strength: { skill },
      limits: { depth, timeMs },
    };
  }),
  ...STEPS.map((step): BotAccount => {
    const [nodes, temperature, spread] = LEELA_LEVELS[step - 1]!;
    return {
      level: `leela-${step}`,
      userId: ENGINE_BOT_USER_IDS[`leela-${step}`],
      handle: `gambit-leela-${step}`,
      strength: { options: { Temperature: temperature, PolicyTemperature: spread } },
      limits: { nodes, timeMs: 1000 },
      leela: true,
    };
  }),
];

export function botAccountByLevel(level: string): BotAccount | undefined {
  return BOT_ACCOUNTS.find((bot) => bot.level === level);
}

export function botAccountByUserId(userId: string): BotAccount | undefined {
  return BOT_ACCOUNTS.find((bot) => bot.userId === userId);
}
