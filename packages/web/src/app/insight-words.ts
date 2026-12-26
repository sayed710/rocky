/** What the insights page says, in both languages. */
import type { FactName, Finding } from './insight-facts.js';
import type { Pace } from './insight-games.js';

type Words = readonly [en: string, ar: string];
export const PACE_NAMES: Readonly<Record<Pace, Words>> = { bullet: ['Bullet', 'خاطف'], blitz: ['Blitz', 'سريع جدًا'], rapid: ['Rapid', 'سريع'], classical: ['Classical', 'كلاسيكي'], daily: ['Daily', 'بالمراسلة'] };
export const percent = (share: number): string => `${Math.round(share * 100)}%`;

export function gamesWord(count: number, ar: boolean): string {
  if (!ar) return `${count} ${count === 1 ? 'game' : 'games'}`;
  if (count === 1) return 'مباراة واحدة';
  if (count === 2) return 'مباراتان';
  const last = count % 100;
  return `${count} ${last >= 3 && last <= 10 ? 'مباريات' : 'مباراة'}`;
}

/** After a verb: "you made three points". */
export function pointsWord(count: number, ar: boolean): string {
  if (!ar) return `${count} ${count === 1 ? 'point' : 'points'}`;
  if (count === 1) return 'نقطة واحدة';
  if (count === 2) return 'نقطتين';
  return `\u2066${count}\u2069 ${Number.isInteger(count) && count % 100 >= 3 && count % 100 <= 10 ? 'نقاط' : 'نقطة'}`;
}

/** For every split its title, the names of its groups, and how a finding about a group begins. */
const FACTS: Readonly<Record<FactName, { readonly title: Words; readonly groups: Readonly<Record<string, readonly [name: Words, said: Words]>> }>> = {
  streak: { title: ['The game right after another', 'المباراة التالية مباشرة'], groups: {
    won: [['After a win', 'بعد فوز'], ['Right after a win', 'بعد الفوز مباشرة']], lost: [['After a loss', 'بعد خسارة'], ['Right after a loss', 'بعد الخسارة مباشرة']] } },
  strength: { title: ['Who you played', 'قوة الخصم'], groups: {
    stronger: [['Stronger than you', 'أقوى منك'], ['Against stronger players', 'أمام الأقوى منك']], equal: [['About as strong', 'في مستواك'], ['Against players of your strength', 'أمام من في مستواك']], weaker: [['Weaker than you', 'أضعف منك'], ['Against weaker players', 'أمام الأضعف منك']] } },
  hour: { title: ['Time of day', 'وقت اليوم'], groups: {
    night: [['Midnight to 6', 'من منتصف الليل إلى 6'], ['After midnight', 'بعد منتصف الليل']], morning: [['6 to noon', 'من 6 إلى الظهر'], ['In the morning', 'في الصباح']],
    noon: [['Noon to 6', 'من الظهر إلى 6 مساءً'], ['In the afternoon', 'بعد الظهر']], evening: [['6 to midnight', 'من 6 مساءً إلى منتصف الليل'], ['In the evening', 'في المساء']] } },
  weekday: { title: ['Day of the week', 'يوم الأسبوع'], groups: Object.fromEntries(([['Sunday', 'الأحد'], ['Monday', 'الاثنين'], ['Tuesday', 'الثلاثاء'], ['Wednesday', 'الأربعاء'], ['Thursday', 'الخميس'], ['Friday', 'الجمعة'], ['Saturday', 'السبت']] as const)
    .map(([en, ar], day) => [String(day), [[en, ar], [`On ${en}s`, `يوم ${ar}`]]])) },
  length: { title: ['Length of the game', 'طول المباراة'], groups: {
    short: [['Up to 25 moves', 'حتى 25 نقلة'], ['In short games', 'في المباريات القصيرة']], middle: [['26 to 45 moves', 'من 26 إلى 45 نقلة'], ['In games of middle length', 'في المباريات المتوسطة']], long: [['Longer', 'أطول من ذلك'], ['In long games', 'في المباريات الطويلة']] } },
  castling: { title: ['Castling', 'التبييت'], groups: {
    early: [['By move 10', 'حتى النقلة 10'], ['When you castle by move 10', 'عندما تبيّت حتى النقلة 10']], late: [['Later', 'بعدها'], ['When you castle after move 10', 'عندما تبيّت بعد النقلة 10']], never: [['Never', 'دون تبييت'], ['When you never castle', 'عندما لا تبيّت أبدًا']] } },
  ahead: { title: ['Turning a lead into a win', 'تحويل التقدّم إلى فوز'], groups: { ahead: [['A piece or more ahead', 'متقدّم بقطعة أو أكثر'], ['', '']] } },
  behind: { title: ['Coming back', 'العودة بعد التأخر'], groups: { behind: [['A piece or more behind', 'متأخر بقطعة أو أكثر'], ['', '']] } },
};

export function factWords(name: FactName, ar: boolean): { readonly title: string; readonly groups: Readonly<Record<string, string>> } {
  const { title, groups } = FACTS[name], at = ar ? 1 : 0;
  return { title: title[at], groups: Object.fromEntries(Object.entries(groups).map(([key, [name_]]) => [key, name_[at]])) };
}

const ADVICE: Readonly<Record<string, Words>> = {
  'streak lost': ['Take a break before the next one.', 'خذ راحة قبل التالية.'], 'hour night': ['Sleep first, the points will wait.', 'نم أولًا، والنقاط ستنتظرك.'],
  'length long': ['Endgame practice would pay off most.', 'التدريب على النهايات هو الأنفع لك.'], 'length short': ['Look at your openings and at early traps.', 'راجع افتتاحياتك والفخاخ المبكرة.'],
  'castling never': ['Bring the king to safety before attacking.', 'أمّن ملكك قبل أن تهاجم.'], 'castling late': ['Castle a little earlier.', 'بيّت أبكر قليلًا.'],
};
export function findingWords({ name, key, record, rest }: Finding, ar: boolean): { readonly title: string; readonly text: string } {
  const at = ar ? 1 : 0, said = FACTS[name].groups[key]![1][at], worse = record.score < rest.score;
  const advice = worse ? ADVICE[`${name} ${key}`]?.[at] : undefined;
  const [mine, others] = [percent(record.score), percent(rest.score)].map((share) => `\u2066${share}\u2069`);
  return {
    title: `${said}${ar ? '، ' : ' you score '}${ar ? (worse ? 'نتيجتك أقل' : 'نتيجتك أعلى') : worse ? 'less' : 'more'}`,
    text: `${ar ? `${mine} مقابل ${others} في بقية المباريات.` : `${mine} against ${others} in your other games.`}${advice ? ` ${advice}` : ''}`,
  };
}
