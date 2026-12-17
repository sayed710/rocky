import { Position } from './position';

export const dailySeed = (day:number) => Math.imul(day,2654435761)>>>0;

/** Generate original edge mates. The strong king controls the escape file.
 * Reflect, rotate and swap colors, and check the solution against the rules engine. */
export function edgeMate(seed:number):Position {
  const positive=Math.abs(Math.trunc(seed));
  const black=positive%2===1;
  const map=(x:number,y:number)=>{
    if(positive&2)x=7-x;
    if(positive&4)y=7-y;
    return positive&8? x*8+y : y*8+x;
  };
  const rank=1+(positive>>>4)%6;
  const king=map(0,rank),support=map(2,rank);
  const file=3+(positive>>>8)%5;
  const row=rank<4?7:0;
  const source=map(file,row);
  const queen=(positive&128)!==0 && Math.abs(rank-row)!==file;
  const cells=Array<string>(64).fill('1');
  cells[king]=black?'K':'k';
  cells[support]=black?'k':'K';
  cells[source]=black?(queen?'q':'r'):(queen?'Q':'R');
  const board=Array.from({length:8},(_,r)=>cells.slice(8*r,8*r+8).join('').replace(/1+/g,m=>String(m.length))).join('/');
  return Position.fromFen(board+(black?' b':' w')+' - - 0 1');
}
