/** Stable user identities reserved for the platform's first-party engine opponents. */
export const ENGINE_BOT_USER_IDS = {
  novice: '00000000-0000-7000-8000-000000000001',
  club: '00000000-0000-7000-8000-000000000002',
  master: '00000000-0000-7000-8000-000000000003',
  'stockfish-1': '00000000-0000-7000-8000-000000000011',
  'stockfish-2': '00000000-0000-7000-8000-000000000012',
  'stockfish-3': '00000000-0000-7000-8000-000000000013',
  'stockfish-4': '00000000-0000-7000-8000-000000000014',
  'stockfish-5': '00000000-0000-7000-8000-000000000015',
  'stockfish-6': '00000000-0000-7000-8000-000000000016',
  'stockfish-7': '00000000-0000-7000-8000-000000000017',
  'stockfish-8': '00000000-0000-7000-8000-000000000018',
  'leela-1': '00000000-0000-7000-8000-000000000021',
  'leela-2': '00000000-0000-7000-8000-000000000022',
  'leela-3': '00000000-0000-7000-8000-000000000023',
  'leela-4': '00000000-0000-7000-8000-000000000024',
  'leela-5': '00000000-0000-7000-8000-000000000025',
  'leela-6': '00000000-0000-7000-8000-000000000026',
  'leela-7': '00000000-0000-7000-8000-000000000027',
  'leela-8': '00000000-0000-7000-8000-000000000028',
} as const;

const ENGINE_BOT_IDS = new Set<string>(Object.values(ENGINE_BOT_USER_IDS));

/** Recognize only the reserved first-party opponent IDs, never arbitrary bot-like handles. */
export function isEngineBotUserId(userId: string): boolean {
  return ENGINE_BOT_IDS.has(userId);
}

/** Two first-party engines playing each other: nobody's own game, so anyone may study it. */
export function isEngineGamePlayers(players: { readonly white: string; readonly black: string }): boolean {
  return isEngineBotUserId(players.white) && isEngineBotUserId(players.black);
}

/** First-party engine opponents do not turn a game into human-vs-human play. */
export function isHumanGamePlayers(players: { readonly white: string; readonly black: string }): boolean {
  return !isEngineBotUserId(players.white) && !isEngineBotUserId(players.black);
}
