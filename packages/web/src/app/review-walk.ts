import { Position, type Variant } from '@chess-platform/core';
import type { GameReviewMove, GameReviewResponse } from '../api/models.js';
import { moveDeed } from './move-deed.js';

/** Classes with something better to show. */
export const reviewErrors:ReadonlySet<string>=new Set(['inaccuracy','mistake','miss','missed_win','blunder']);
/** Where the guided walk stops. Inaccuracies are left to the one-move-at-a-time controls. */
export const keyClasses:ReadonlySet<string>=new Set(['brilliant','great','mistake','miss','missed_win','blunder']);

export const whiteToMove=(move:GameReviewMove)=>move.fenBefore.split(' ')[1]==='w';
const lastBook=(moves:readonly GameReviewMove[])=>moves.map(m=>m.classification).lastIndexOf('book');

/** Stops of the guided walk, in game order. A game without any starts at its first move. */
export function keyMoments(moves:readonly GameReviewMove[]):number[]{
  if(!moves.length)return [];
  const book=lastBook(moves);
  const found=moves.flatMap((m,i)=>i===book||keyClasses.has(m.classification)?[i]:[]);
  return [...new Set([...(found.length?found:[0]),moves.length-1])];
}

/** The engine's verdict before or after a move, turned from the mover's view to White's. */
export function whiteEvaluation(move:GameReviewMove,played:boolean):{score:number;text:string}{
  const value=played?move.assessment.after:move.assessment.before;
  if('result' in value)return {score:value.result==='1-0'?1:value.result==='0-1'?-1:0,text:value.result};
  const mine=(whiteToMove(move)?1:-1)*value.evalValue;
  return value.evalKind==='mate'?
    {score:Math.sign(mine),text:(mine<0?'−':'')+'M'+Math.abs(mine)}:
    {score:Math.tanh(mine/400),text:(mine>0?'+':'')+(mine/100).toFixed(2)};
}

/** `3.2s`, or `1:05` from a minute on. */
export const thinkingTime=(ms:number)=>ms<60_000?(ms/1000).toFixed(1)+'s':Math.floor(ms/60_000)+':'+String(Math.floor(ms/1000)%60).padStart(2,'0');

const standing=(win:number)=>win>=.8?4:win>=.6?3:win>.4?2:win>.2?1:0;
const standings=[['losing','خاسرًا'],['worse','أضعف'],['equal','متعادلًا'],['better','أفضل'],['winning','فائزًا']] as const;

/** One short sentence on why the move got its grade. It never names the better move. */
export function moveReason(review:GameReviewResponse,index:number,ar:boolean):string{
  const m=review.moves[index]!;
  const t=(en:string,arabic:string)=>ar?arabic:en;
  const {before,after,centipawnLoss:loss}=m.assessment;
  const side=whiteToMove(m)?t('White','الأبيض'):t('Black','الأسود');
  if(after.kind==='terminal')return t('The game ends here.','تنتهي المباراة هنا.');
  if(m.classification==='book')return review.opening&&index===lastBook(review.moves)?
    t('Opening: ','الافتتاح: ')+'\u2066'+review.opening.name+' ('+review.opening.eco+')\u2069':
    t('A known opening move.','نقلة معروفة في الافتتاح.');
  const deed=review.variant==='standard'?moveDeed(m,review.moves[index-1],ar):'';
  const say=(why:string)=>deed?deed+' '+why:why;
  if(reviewErrors.has(m.classification)){
    if(before.evalKind==='mate'&&before.evalValue>0&&!(after.evalKind==='mate'&&after.evalValue>0))
      return say(t('The engine no longer sees the forced mate.','لم يعد المحرك يرى المات الإجباري بعد النقلة.'));
    if(after.evalKind==='mate'&&after.evalValue<0)
      return say(t('The opponent now has forced mate.','لدى الخصم مات إجباري بعد النقلة.'));
    const lost=Math.round(((m.winBefore??0)-(m.winAfter??0))*100);
    if(m.winBefore!==undefined&&m.winAfter!==undefined&&lost>0){
      const from=standings[standing(m.winBefore)]!,to=standings[standing(m.winAfter)]!;
      return say(from!==to?
        t(side+' was '+from[0]+' and is now '+to[0]+'.',side+' كان '+from[1]+' وأصبح '+to[1]+'.'):
        t(side+' is still '+to[0]+', but gave up \u2066'+lost+'%\u2069 of the winning chances.',
          side+' ما زال '+to[1]+'، لكنه خسر \u2066'+lost+'%\u2069 من فرص الفوز.'));
    }
  }
  if(m.classification==='brilliant')return t('Offers material and keeps the advantage.','تعرض قطعة وتحافظ على الأفضلية.');
  if(m.classification==='great')return say(t('Every other move here is clearly weaker.','أي نقلة أخرى هنا أضعف بكثير.'));
  if(m.assessment.bestMove===m.move)return say(t('The engine’s first choice.','هذه النقلة هي اختيار المحرك الأول.'));
  if(m.classification==='excellent')return say(t('Almost as good as the engine’s choice.','قريبة جدًا من اختيار المحرك.'));
  if(deed&&!reviewErrors.has(m.classification))return deed;
  return say(loss!==null&&loss>0?t('The evaluation fell by '+(loss/100).toFixed(2)+' pawns for the moving side.',
    'انخفض التقييم بمقدار '+(loss/100).toFixed(2)+' بيدق للطرف الذي لعب.'):
    t('Compare the position before and after this move.','قارن الوضع قبل النقلة وبعدها.'));
}

/** The arrow a graded move gets: what was better, or what a brilliant one prepared (`true`). */
export function reviewArrow(m:GameReviewMove):readonly [string|null,boolean]{
  const {bestMove,bestLine}=m.assessment;
  if(m.classification==='brilliant')return [bestLine[0]===m.move?bestLine[1]??null:null,true];
  return [reviewErrors.has(m.classification)&&bestMove!==m.move?bestMove:null,false];
}

/** Legal destinations by origin square, for the board's own move input. */
export function legalTargets(fen:string,variant:Variant='standard'):Map<string,string[]>{
  const targets=new Map<string,string[]>();
  const pos=Position.fromFen(fen,variant);
  for(const move of pos.legalMoves()){
    const uci=pos.toUci(move),from=uci.slice(0,2);
    targets.set(from,[...(targets.get(from)??[]),uci.slice(2,4)]);
  }
  return targets;
}
