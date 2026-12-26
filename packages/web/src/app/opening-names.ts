/** Names for openings by their moves, from the table the server uses (CC0, see `packages/ai-features/src/opening-lines.ts`). */
export interface OpeningName { readonly family: string; readonly name: string; /** Half-moves that make the family's own moves. */ readonly plies: number }
export type NameOpening = (uci: readonly string[]) => OpeningName | null;

export const OPENING_NAMES_FILE = '/opening-names.txt';

/** One line per row: ECO code, name, moves. */
export function openingNames(table: string): NameOpening {
  const names = new Map<string, string>();
  let longest = 0;
  for (const row of table.split('\n')) {
    const [, name, moves] = row.split('\t');
    if (!name || !moves) continue;
    names.set(moves, name);
    longest = Math.max(longest, moves.split(' ').length);
  }
  return (uci) => {
    let found: string | null = null, family = '', plies = 0, line = '';
    for (const [i, move] of uci.slice(0, longest).entries()) {
      line += (i ? ' ' : '') + move;
      const name = names.get(line);
      if (!name) continue;
      found = name;
      const [mine] = name.split(':') as [string];
      if (mine !== family) { family = mine; plies = i + 1; }
    }
    return found === null ? null : { family, name: found, plies };
  };
}

let table: Promise<NameOpening> | null = null;
/** The table is big, so it is fetched only where names are needed, and once. */
export function loadOpeningNames(): Promise<NameOpening> {
  table ??= fetch(OPENING_NAMES_FILE).then(async (response) => {
    if (!response.ok) throw new Error(`opening names: ${response.status}`);
    return openingNames(await response.text());
  });
  // A failed look must not be remembered as the answer.
  table.catch(() => { table = null; });
  return table;
}

const ARABIC: Readonly<Record<string, string>> = {
  'Sicilian Defense': 'الدفاع الصقلي', 'French Defense': 'الدفاع الفرنسي', 'Caro-Kann Defense': 'دفاع كارو كان', 'Italian Game': 'الافتتاح الإيطالي',
  'Ruy Lopez': 'الافتتاح الإسباني', 'Scotch Game': 'الافتتاح الإسكتلندي', 'Vienna Game': 'افتتاح فيينا', 'Four Knights Game': 'الأحصنة الأربعة',
  'Three Knights Opening': 'الأحصنة الثلاثة', "Petrov's Defense": 'دفاع بتروف', 'Philidor Defense': 'دفاع فيليدور', "King's Gambit": 'جامبيت الملك',
  "King's Gambit Accepted": 'جامبيت الملك المقبول', "King's Gambit Declined": 'جامبيت الملك المرفوض', "King's Pawn Game": 'افتتاح بيدق الملك',
  "King's Knight Opening": 'افتتاح حصان الملك', "Bishop's Opening": 'افتتاح الفيل', 'Center Game': 'افتتاح الوسط', 'Danish Gambit': 'الجامبيت الدنماركي',
  'Ponziani Opening': 'افتتاح بونزياني', 'Scandinavian Defense': 'الدفاع الإسكندنافي', 'Pirc Defense': 'دفاع بيرك', 'Modern Defense': 'الدفاع الحديث',
  'Alekhine Defense': 'دفاع أليخين', 'Nimzowitsch Defense': 'دفاع نيمزوفيتش', 'Owen Defense': 'دفاع أوين', "Queen's Gambit": 'جامبيت الوزير',
  "Queen's Gambit Declined": 'جامبيت الوزير المرفوض', "Queen's Gambit Accepted": 'جامبيت الوزير المقبول', 'Slav Defense': 'الدفاع السلافي',
  'Semi-Slav Defense': 'الدفاع شبه السلافي', "Queen's Pawn Game": 'افتتاح بيدق الوزير', 'London System': 'نظام لندن', 'Trompowsky Attack': 'هجوم ترومبوفسكي',
  'Indian Defense': 'الدفاع الهندي', "King's Indian Defense": 'الدفاع الهندي الملكي', "King's Indian Attack": 'الهجوم الهندي الملكي', 'Nimzo-Indian Defense': 'دفاع نيمزو الهندي',
  "Queen's Indian Defense": 'الدفاع الهندي الوزيري', 'Grünfeld Defense': 'دفاع جرونفيلد', 'Benoni Defense': 'دفاع بينوني', 'Benko Gambit': 'جامبيت بنكو',
  'Dutch Defense': 'الدفاع الهولندي', 'English Defense': 'الدفاع الإنجليزي', 'English Opening': 'الافتتاح الإنجليزي', 'Zukertort Opening': 'افتتاح زوكرتورت',
  'Réti Opening': 'افتتاح ريتي', "Bird Opening": 'افتتاح بيرد', 'Catalan Opening': 'الافتتاح الكاتالاني', 'Budapest Defense': 'دفاع بودابست',
  'Englund Gambit': 'جامبيت إنجلوند', 'Blackmar-Diemer Gambit': 'جامبيت بلاكمار ديمر', 'Nimzo-Larsen Attack': 'هجوم نيمزو لارسن', 'Van Geet Opening': 'افتتاح فان جيت',
  "Van't Kruijs Opening": 'افتتاح فانت كرويس', 'Polish Opening': 'الافتتاح البولندي', 'Grob Opening': 'افتتاح جروب', 'Rat Defense': 'دفاع الفأر', 'Horwitz Defense': 'دفاع هورفيتز',
  'Latvian Gambit': 'الجامبيت اللاتفي', 'Elephant Gambit': 'جامبيت الفيل', 'Tarrasch Defense': 'دفاع تاراش', 'Rapport-Jobava System': 'نظام رابورت جوبافا',
  'Mieses Opening': 'افتتاح ميزس', 'Hungarian Opening': 'الافتتاح المجري', 'Ware Opening': 'افتتاح وير', "Anderssen's Opening": 'افتتاح أندرسن',
};
export const arabicFamily = (family: string): string => ARABIC[family] ?? family;
