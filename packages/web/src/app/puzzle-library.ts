import { Position } from '@chess-platform/core';

export type Puzzle = [id:string, fen:string, line:string[], rating:number, themes:string];
/** Themes of the puzzles, the most telling first: a note about a puzzle speaks of the first one it has. */
export const themeGroups = [
  { id:'patterns', name:['أشكال المات','Mating patterns'], themes:[
    ['operaMate','مات الأوبرا','Opera mate'],
    ['backRankMate','مات الصف الأخير','Back-rank mate'],
    ['smotheredMate','المات المخنوق','Smothered mate'],
    ['morphysMate','مات مورفي','Morphy’s mate'],
    ['arabianMate','المات العربي','Arabian mate'],
    ['anastasiaMate','مات أناستازيا','Anastasia’s mate'],
    ['pillsburysMate','مات بيلسبري','Pillsbury’s mate'],
    ['epauletteMate','مات الكتفين','Epaulette mate'],
    ['swallowstailMate','مات ذيل السنونو','Swallow’s tail mate'],
    ['dovetailMate','مات ذيل الحمامة','Dovetail mate'],
    ['hookMate','مات الخطّاف','Hook mate'],
    ['cornerMate','مات الزاوية','Corner mate'],
    ['bodenMate','مات بودن','Boden’s mate'],
    ['doubleBishopMate','مات الفيلين','Two bishops mate'],
    ['balestraMate','مات باليسترا','Balestra mate'],
    ['blindSwineMate','مات الرخين على السابع','Blind swine mate'],
    ['killBoxMate','مات الصندوق','Kill box mate'],
    ['triangleMate','مات المثلث','Triangle mate'],
    ['vukovicMate','مات فوكوفيتش','Vuković mate'],
  ]},
  { id:'mates', name:['احسب حتى المات','Calculate to mate'], themes:[
    ['mateIn1','مات في نقلة','Mate in one'],
    ['mateIn2','مات في نقلتين','Mate in two'],
    ['mateIn3','مات في ثلاث','Mate in three'],
  ]},
  { id:'tactics', name:['التكتيك','Tactics'], themes:[
    ['fork','الشوكة','Fork'],
    ['pin','التثبيت','Pin'],
    ['skewer','السيخ','Skewer'],
    ['discoveredCheck','الكش بالكشف','Discovered check'],
    ['discoveredAttack','الهجوم بالكشف','Discovered attack'],
    ['doubleCheck','الكش المزدوج','Double check'],
    ['trappedPiece','قطعة محاصرة','Trapped piece'],
    ['capturingDefender','أخذ المدافع','Capture the defender'],
    ['deflection','الإبعاد','Deflection'],
    ['attraction','الجذب','Attraction'],
    ['interference','قطع الخط','Interference'],
    ['clearance','إخلاء المربع','Clearance'],
    ['intermezzo','النقلة البينية','Intermediate move'],
    ['xRayAttack','الهجوم عبر قطعة','X-ray attack'],
    ['zugzwang','أي نقلة تخسر','Zugzwang'],
    ['enPassant','الأخذ بالمرور','En passant'],
    ['sacrifice','التضحية','Sacrifice'],
    ['hangingPiece','قطعة بلا حماية','Hanging piece'],
    ['defensiveMove','الدفاع','Defense'],
    ['promotion','الترقية','Promotion'],
    ['quietMove','النقلة الهادئة','Quiet move'],
  ]},
  { id:'attack', name:['الهجوم على الملك','Attack on the king'], themes:[
    ['attackingF2F7','الهجوم على \u2066f2\u2069 و\u2066f7\u2069','Attack on f2 and f7'],
    ['kingsideAttack','هجوم جناح الملك','Kingside attack'],
    ['exposedKing','ملك مكشوف','Exposed king'],
  ]},
  { id:'endgames', name:['ألغاز النهايات','Endgame puzzles'], themes:[
    ['rookEndgame','نهايات الرخ','Rook endgame'],
    ['pawnEndgame','نهايات البيادق','Pawn endgame'],
    ['bishopEndgame','نهايات الفيل','Bishop endgame'],
    ['knightEndgame','نهايات الحصان','Knight endgame'],
    ['queenEndgame','نهايات الوزير','Queen endgame'],
  ]},
  { id:'phases', name:['مراحل المباراة','Phases of the game'], themes:[
    ['opening','الافتتاح','Opening'],
    ['middlegame','وسط اللعب','Middlegame'],
    ['endgame','النهايات','Endgame'],
  ]},
] as const;
type Themes = typeof themeGroups[number]['themes'][number];
export type Theme = Themes[0];
export const motifs: readonly (readonly [Theme, string, string])[] = themeGroups.flatMap(({themes})=>themes as readonly Themes[]);
export const isTheme = (name:string):name is Theme => motifs.some(([key])=>key===name);
export const themeName = (theme:string, arabic:boolean):string => motifs.find(([key])=>key===theme)?.[arabic?1:2] ?? '';

let cached: Puzzle[] | undefined;
export async function loadPuzzles():Promise<Puzzle[]> {
  if (cached) return cached;
  const response=await fetch('/training-v1.json');
  if(!response.ok) throw Error('Cannot load puzzles');
  const rows:Puzzle[]=await response.json();
  if(!Array.isArray(rows)||rows.length!==20000) throw Error('Incomplete library');
  cached=rows;
  return rows;
}

const byTheme=new WeakMap<readonly Puzzle[],Map<string,Puzzle[]>>();
/** The puzzles of a theme, easiest first. The whole library is sorted once, because the page of themes asks for every one. */
export function puzzlesOf(rows:readonly Puzzle[],theme:string):readonly Puzzle[] {
  let themes=byTheme.get(rows);
  if(!themes){
    themes=new Map();
    for(const puzzle of [...rows].sort((a,b)=>a[3]-b[3]))for(const tag of puzzle[4].split(' ')){
      const those=themes.get(tag);
      if(those)those.push(puzzle);else themes.set(tag,[puzzle]);
    }
    byTheme.set(rows,themes);
  }
  return themes.get(theme)??[];
}

export function solutionText([,fen,moves]:Puzzle){
  let p=Position.fromFen(fen);
  return moves.map(uci=>{
    const move=p.legalMoves().find(m=>p.toUci(m)===uci)!;
    const san=p.toSan(move);
    p=p.play(move);
    return san;
  }).join(' ');
}

export function puzzleQueue(rows:Puzzle[],band:string,theme:string,missedOnly:boolean,
  solved:Set<string>,missed:Set<string>) {
  const candidates=rows.filter(([id,,,rating,tags])=>{
    const level=rating<1100?'1':rating<1500?'2':rating<1900?'3':'4';
    return (!band||level===band)&&(!theme||tags.split(' ').includes(theme))&&(!missedOnly||missed.has(id));
  });
  const fresh=candidates.filter(([id])=>!solved.has(id));
  const queue=fresh.length?fresh:candidates;
  for(let i=queue.length-1;i>0;i--){
    const j=Math.floor(Math.random()*(i+1));
    [queue[i],queue[j]]=[queue[j]!,queue[i]!];
  }
  return queue;
}
