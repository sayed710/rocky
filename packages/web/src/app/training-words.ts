/** What the daily training says about its steps, in both languages, and where each is done. */
import { ENDGAMES } from './endgame-catalog.js';
import { OPENINGS } from './opening-catalog.js';
import type { Exercise, Step } from './training-day.js';

/** Where a step is done; the daily puzzle opens over whatever page it is asked for on. */
export function stepPath({ kind, id }: Step): string | null {
  switch (kind) {
    case 'daily': return null;
    case 'puzzles': return '/puzzles';
    case 'mistakes': return '/mistakes';
    case 'slips': return '/insights?practise';
    case 'openings': return `/openings/${id}`;
    case 'endgames': return `/endgames/${id}`;
    case 'game': return '/';
  }
}

/** Arabic counts one, two, a few and many in words of their own. */
function counted(count: number, [one, two, few, many]: readonly [string, string, string, string]): string {
  if (count === 1) return one;
  if (count === 2) return two;
  const last = count % 100;
  return `${count} ${last >= 3 && last <= 10 ? few : many}`;
}
export const daysWord = (count: number, ar: boolean): string => (ar ? counted(count, ['يوم واحد', 'يومان', 'أيام', 'يومًا']) : `${count} ${count === 1 ? 'day' : 'days'}`);

const named = (all: readonly { readonly id: string; readonly name: readonly [string, string] }[], id: string | undefined, ar: boolean): string =>
  all.find((one) => one.id === id)?.name[ar ? 1 : 0] ?? '';

export function stepName({ kind, id, count }: Step, ar: boolean): string {
  switch (kind) {
    case 'daily': return ar ? 'لغز اليوم' : 'Daily puzzle';
    case 'puzzles': return ar ? `${counted(count, ['لغز', 'لغزان', 'ألغاز', 'لغزًا'])} على مستواك` : `${count} puzzles at your level`;
    case 'mistakes': return ar ? 'أخطاء من مبارياتك هنا' : 'Mistakes from your games here';
    case 'slips': return ar ? 'أخطاء تكررها في الافتتاح' : 'Opening mistakes you repeat';
    case 'openings': return `${ar ? 'تعلّم' : 'Learn'}: ${named(OPENINGS, id, ar)}`;
    case 'endgames': return `${ar ? 'نهاية' : 'Endgame'}: ${named(ENDGAMES, id, ar)}`;
    case 'game': return ar ? 'العب مباراة' : 'Play a game';
  }
}

/** Why it is there. */
export function stepReason({ kind, id, count, mine }: Step, ar: boolean): string {
  switch (kind) {
    case 'daily': return ar ? 'إحماء: مات في نقلة واحدة.' : 'To warm up: mate in one.';
    case 'puzzles': return ar ? 'يزيد تقييمك أو ينقص مع كل لغز.' : 'Your puzzle rating moves with every one.';
    case 'mistakes': return ar ? `حان وقت مراجعة ${counted(count, ['خطأ سابق', 'خطأين سابقين', 'أخطاء سابقة', 'خطأ سابقًا'])}.` : `${count} ${count === 1 ? 'position' : 'positions'} you went wrong in ${count === 1 ? 'is' : 'are'} due again.`;
    case 'slips': return ar ? 'أوضاع وصلت إليها كثيرًا ولعبت فيها نقلة خاطئة.' : 'Positions you keep reaching, and keep playing wrong.';
    case 'openings': return mine ? (ar ? 'تخسر نقاطًا بهذا الافتتاح في مبارياتك.' : 'This one costs you points in your own games.')
      : ar ? `${counted(count, ['خط واحد', 'خطان', 'خطوط', 'خطًا'])}: تراها أولًا، ثم تلعبها من ذاكرتك.` : `Learn ${count} ${count === 1 ? 'line' : 'lines'}, then play ${count === 1 ? 'it' : 'them'} from memory.`;
    case 'endgames': return ENDGAMES.find((one) => one.id === id)?.goal === 'draw' ? (ar ? 'تعادل فيها أمام أفضل لعب.' : 'Hold the draw against the best play.') : ar ? 'اكسبها أمام أفضل دفاع.' : 'Win it against the best defence.';
    case 'game': return ar ? 'جرّب ما تدرّبت عليه، ثم راجع المباراة.' : 'Try what you trained, then review the game.';
  }
}

const MINUTES_EACH: Readonly<Record<Exercise, number>> = { daily: 1, puzzles: 1, mistakes: 1, slips: 0.5, openings: 2, endgames: 4, game: 15 };
export const stepMinutes = ({ kind, count }: Step): number => Math.ceil(MINUTES_EACH[kind] * count);
