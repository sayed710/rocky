import { Position } from '@chess-platform/core';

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

export function parseLine(input:string):Position[] {
  const fen=input.match(/\[FEN\s+"([^"]+)"\]/)?.[1];
  const line=[fen?Position.fromFen(fen):Position.initial()];
  const clean=input.replace(/\[[^\]]*\]|\{[^}]*\}|;[^\n]*|\$\d+/g,' ').replace(/\d+\.{1,3}/g,' ');
  // Ignore recursive annotation variations without splicing moves into the main line.
  let depth=0, main='';
  for(const ch of clean){
    if(ch==='('){depth++;main+=' ';}
    else if(ch===')'){if(--depth<0)throw new Error('PGN');}
    else if(!depth)main+=ch;
  }
  if(depth)throw new Error('PGN');
  const tokens=main.trim().split(/\s+/).filter(v=>v&&!['*','1-0','0-1','1/2-1/2'].includes(v));
  if(tokens.length>1500)throw new Error('PGN');
  for(const token of tokens){
    const current=line[line.length-1]!;
    const san=token.replace(/[+#!?]+$/,'').replaceAll('0','O');
    const move=current.legalMoves().find(m=>current.toUci(m)===token||current.toSan(m).replace(/[+#]+$/,'')===san);
    if(!move)throw new Error('PGN');
    line.push(current.play(move));
  }
  return line;
}
