import { Position } from '@chess-platform/core';
import type { GameReviewMove } from '../api/models.js';
export const tones:Record<string,string>={
  brilliant:'#16bea8',great:'#679bd0',best:'#75ac42',excellent:'#98bb66',good:'#78a68e',
  book:'#c59467',inaccuracy:'#edbf33',mistake:'#f18b37',miss:'#ec6361',missed_win:'#ec6361',blunder:'#de3434'
};
export function playedPosition(move:GameReviewMove){
  try {
    const pos=Position.fromFen(move.fenBefore);
    const legal=pos.legalMoves().find(m=>pos.toUci(m)===move.move);
    return legal ? pos.play(legal).fen() : null;
  } catch { return null; }
}
export function moveAudio(){
  let context:AudioContext|undefined;
  function play(san:string,grade:string){
    try{
      const ctx=context??=new AudioContext();
      if(ctx.state==='suspended')void ctx.resume().catch(()=>{});
      const tap=(hz:number,delay:number,duration:number)=>{
        const osc=ctx.createOscillator(),gain=ctx.createGain(),at=ctx.currentTime+delay;
        osc.type='triangle';
        osc.frequency.setValueAtTime(hz,at);
        osc.frequency.exponentialRampToValueAtTime(hz*.54,at+duration);
        gain.gain.setValueAtTime(.001,at);
        gain.gain.linearRampToValueAtTime(.15,at+.003);
        gain.gain.exponentialRampToValueAtTime(.0001,at+duration);
        osc.connect(gain).connect(ctx.destination);osc.start(at);osc.stop(at+duration);
      };
      if(grade==='brilliant'){
        tap(660,0,.16);tap(880,.075,.17);tap(1320,.145,.2);return;
      }
      tap(san.includes('x')?240:390,0,.053);tap(920,0,.025);
      if(san.includes('x')||san.startsWith('O-O'))tap(310,.07,.09);
      if(/[+#]$/.test(san))tap(790,.12,.22);
    }catch{ /* Audio is optional. */ }
  }
  return {play,close(){void context?.close().catch(()=>{});context=undefined;}};
}
