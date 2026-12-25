import type { AnalysisLine } from '../api/models.js';

export type PracticeLevel = 'easy' | 'medium' | 'hard';

/** How many centipawns below its best move the computer may settle for. */
const SLACK: Record<PracticeLevel, number> = { easy: 300, medium: 70, hard: 0 };
const points = ({ evaluation: { type, value } }: AnalysisLine): number =>
  type === 'cp' ? value : value > 0 ? 100_000 - value : -100_000 - value;

/** The computer's move out of the engine's lines; an easier computer picks a weaker one more often. */
export function practiceMove(lines: readonly AnalysisLine[], level: PracticeLevel, random = Math.random): string | null {
  const [best] = lines;
  if (!best) return null;
  const allowed = lines.filter((line) => points(best) - points(line) <= SLACK[level]);
  return allowed[Math.floor(random() * allowed.length)]?.moves[0] ?? best.moves[0] ?? null;
}
