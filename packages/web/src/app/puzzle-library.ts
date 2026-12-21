import { Position } from '@chess-platform/core';

export type Puzzle = [id:string, fen:string, line:string[], rating:number, themes:string];
export const motifs = [
  ['mateIn1','مات في نقلة','Mate in one'],
  ['mateIn2','مات في نقلتين','Mate in two'],
  ['mateIn3','مات في ثلاث','Mate in three'],
  ['backRankMate','مات الصف الأخير','Back-rank mate'],
  ['smotheredMate','المات المخنوق','Smothered mate'],
  ['fork','الشوكة','Fork'],
  ['pin','التثبيت','Pin'],
  ['skewer','السيخ','Skewer'],
  ['discoveredAttack','الهجوم بالكشف','Discovered attack'],
  ['doubleCheck','الكش المزدوج','Double check'],
  ['deflection','الإبعاد','Deflection'],
  ['attraction','الجذب','Attraction'],
  ['clearance','إخلاء المربع','Clearance'],
  ['intermezzo','النقلة البينية','Intermediate move'],
  ['sacrifice','التضحية','Sacrifice'],
  ['hangingPiece','قطعة بلا حماية','Hanging piece'],
  ['defensiveMove','الدفاع','Defense'],
  ['promotion','الترقية','Promotion'],
  ['quietMove','النقلة الهادئة','Quiet move'],
  ['kingsideAttack','هجوم جناح الملك','Kingside attack'],
  ['opening','الافتتاح','Opening'],
  ['middlegame','وسط اللعب','Middlegame'],
  ['endgame','النهايات','Endgame'],
  ['rookEndgame','نهايات الرخ','Rook endgame'],
  ['pawnEndgame','نهايات البيادق','Pawn endgame'],
] as const;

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
