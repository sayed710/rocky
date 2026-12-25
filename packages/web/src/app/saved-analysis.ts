import type { PgnTags } from './move-tree.js';

/** Starts the description of a study made by Save on the analysis board, which tells it from a study written by hand. */
export const SAVED_ANALYSIS = 'Analysis board';

/** The game's own tags travel in the description: a study chapter has no place for them. */
export const savedDescription = (tags: PgnTags): string => `${SAVED_ANALYSIS}\n${JSON.stringify(tags)}`;

export const isSavedAnalysis = (description: string): boolean => description.startsWith(`${SAVED_ANALYSIS}\n`);

/** The tags kept by {@link savedDescription}; none when someone has rewritten the description. */
export function savedTags(description: string): PgnTags {
  try {
    const kept = JSON.parse(description.slice(SAVED_ANALYSIS.length + 1)) as unknown;
    return Object.fromEntries(Object.entries(kept ?? {}).filter((tag): tag is [string, string] => typeof tag[1] === 'string'));
  } catch { return {}; }
}
