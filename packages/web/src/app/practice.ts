import { Position } from '@chess-platform/core';

export { edgeMate } from '@chess-platform/core';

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
