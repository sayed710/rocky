import { mentorTip } from './mentor.js';
import { Position } from '@chess-platform/core';
import { moveAudio, tones } from './replay.js';
import type { GameReviewMove, GameReviewResponse } from '../api/models.js';
import { gameReviewAnnotation } from './game-review-annotation.js';

const errors = new Set(['mistake','blunder','miss','missed_win','inaccuracy']);
const white = (move:GameReviewMove) => move.fenBefore.split(' ')[1] === 'w';

// The API expresses both scores from the mover's perspective. Keep White above
// the midline even when the user flips the board or reviews Black alone.
export function whiteScore(move:GameReviewMove):number {
  const after=move.assessment.after;
  if(after.kind==='terminal')return after.result==='1-0'?1:after.result==='0-1'?-1:0;
  const relative=after.evalKind==='mate'?Math.sign(after.evalValue):Math.tanh(after.evalValue/400);
  return white(move)?relative:-relative;
}

function bestLine(move:GameReviewMove,variant:string):string[] {
  const best=move.assessment.bestMove;
  if(!best)return [];
  if(variant!=='standard')return [best];
  const line=move.assessment.bestLine;
  const result:string[]=[];
  try{
    let pos=Position.fromFen(move.fenBefore);
    for(const uci of line?.[0]===best?line.slice(0,6):[best]){
      const found=pos.legalMoves().find(m=>pos.toUci(m)===uci);
      if(!found)break;
      result.push(pos.toSan(found));
      pos=pos.play(found);
    }
  }catch{return [best];}
  return result.length?result:[best];
}

export function mountReviewGuide(root:HTMLElement, review:GameReviewResponse, ar:boolean,
    label:(value:string)=>string, visit:(index:number)=>void, onQuiz:()=>void=()=>{}){
  const doc=root.ownerDocument;
  const t=(en:string,arabic:string)=>ar?arabic:en;
  const el=<K extends keyof HTMLElementTagNameMap>(tag:K,text='',cls='')=>{
    const node=doc.createElement(tag);node.className=cls;node.textContent=text;return node;
  };
  const button=(text:string,title:string,run:()=>void)=>{
    const node=el('button',text,'button');node.type='button';
    node.title=title;node.setAttribute('aria-label',title);node.onclick=run;return node;
  };
  const moves=review.moves;
  const last=moves.length-1;
  let current=-1;
  let timer:ReturnType<typeof setInterval>|undefined;
  let advancing=false;
  const moments=moves.flatMap((m,i)=>errors.has(m.classification)?[i]:[]);
  const scores=el('div','','rg-scores');
  for(const side of [true,false]){
    const group=moves.filter(m=>white(m)===side);
    if(!group.length)continue;
    const card=el('div','',side?'rg-white':'rg-black');
    const clean=group.filter(m=>!errors.has(m.classification)).length;
    const name=side?t('White','الأبيض'):t('Black','الأسود');
    card.append(el('small',name+(side===(review.playerColor==='white')?t(' · You',' · أنت'):'')),
      el('strong',Math.round(clean/group.length*1000)/10+'%'),
      el('small',t('Clean moves ','نقلات سليمة ')+'\u2066'+clean+' / '+group.length+'\u2069'));
    scores.append(card);
  }
  const explanation=el('details');
  explanation.append(el('summary',t('How is this calculated?','إزاي بنحسب النسبة؟')),
    el('p',t('Share of reviewed moves without an inaccuracy, mistake, missed chance or blunder. The graph shows White’s advantage above the center line.',
      'نسبة النقلات المراجَعة من غير عدم دقة أو خطأ أو فرصة ضائعة أو خطأ فادح. ارتفاع المنحنى عن المنتصف يعني أفضلية للأبيض.')));
  const balance=el('div','','rg-balance');
  balance.dir='ltr';
  const meter=el('div','','rg-meter');
  meter.setAttribute('aria-hidden','true');
  const value=el('strong');
  balance.append(el('small',t('White','الأبيض')),meter,value);
  const graph=el('div','','rg-graph');graph.dir='ltr';
  const svg=(tag:string,attrs:Record<string,string>)=>{
    const n=doc.createElementNS('http://www.w3.org/2000/svg',tag);
    for(const [k,v] of Object.entries(attrs))n.setAttribute(k,v);
    return n;
  };
  const plot=svg('svg',{viewBox:'0 0 300 80',preserveAspectRatio:'none','aria-hidden':'true'});
  const x=(i:number)=>last===0?150:4+i*292/last;
  const y=(i:number)=>40-whiteScore(moves[i]!)*35;
  const points=moves.map((_,i)=>x(i)+','+y(i)).join(' ');
  plot.append(svg('polygon',{points:'0,80 0,'+y(0)+' '+points+' 300,'+y(last)+' 300,80',fill:'#f7e9ca'}),
    svg('path',{d:'M0 40 H300',stroke:'#978e7e','stroke-dasharray':'3 3'}),
    svg('polyline',{points,fill:'none',stroke:'#61bba0','stroke-width':'2'}));
  moves.forEach((m,i)=>{
    if(['good','excellent'].includes(m.classification))return;
    plot.append(svg('circle',{cx:String(x(i)),cy:String(y(i)),r:'3.2',fill:tones[m.classification]??'#aaa',stroke:'#412418'}));
  });
  const marker=svg('path',{stroke:'#e29e36','stroke-width':'2.5'});
  plot.append(marker);
  const scrub=el('input');scrub.type='range';scrub.min='0';scrub.max=String(last);scrub.value='0';
  scrub.setAttribute('aria-label',t('Explore evaluations','تصفّح تقييم النقلات'));
  graph.append(plot,scrub);
  const title=el('strong'),detail=el('div'),evaluation=el('small');
  const mentor=el('div','','mentor-tip');
  const options=doc.getElementById('mentor-options');
  // An open quiz owns the answer: nothing else in the guide may show or say it until it is solved.
  const solved=new Set<number>();
  let quizzing=false;
  const setQuizzing=(open:boolean)=>{
    quizzing=open;
    detail.hidden=open;
    insight.hidden=open || !moves[current];
  };
  const refreshMentor=()=>{
    const m=moves[current],index=current;
    if(m && review.variant==='standard'){
      setQuizzing(mentorTip(mentor,m,bestLine(m,review.variant),ar,solved.has(index)?undefined:()=>{
        solved.add(index);silence();setQuizzing(false);onQuiz();
      }));
    }else{mentor.replaceChildren();mentor.hidden=true;setQuizzing(false);}
  };
  const changeMentor=()=>{silence();refreshMentor();onQuiz();};
  options?.addEventListener('change',changeMentor);
  const coach=el('div','','rg-coach');coach.setAttribute('aria-live','polite');
  const insight=el('details'),reason=el('p'),variation=el('div');
  variation.dir='ltr';
  insight.append(el('summary',t('Explain this move','اشرح النقلة')),reason,variation);
  coach.append(title,detail,evaluation,insight);
  const win=doc.defaultView;
  const speech=win?.speechSynthesis;
  const audioStatus=el('small');
  const listen=t('Listen to explanation','اسمع الشرح');
  let active:SpeechSynthesisUtterance|undefined;
  let cancelWait:(()=>void)|undefined;
  function silence(){
    cancelWait?.();
    const playing=active;
    active=undefined;
    audio.textContent=audio.title=listen;
    audio.setAttribute('aria-label',listen);
    audioStatus.textContent='';
    if(playing)speech?.cancel();
  }
  const audio=button(listen,listen,()=>{
    stop();
    if(active||cancelWait){silence();return;}
    readMove(true);
  });
  function readMove(wait:boolean){
    if(!speech||!win||current<0)return;
    const lang=ar?'ar':'en';
    const voices=speech.getVoices();
    if(wait&&!voices.length){
      audioStatus.textContent=t('Loading voices…','جاري تحميل الأصوات…');
      audio.textContent=audio.title=t('Cancel','إلغاء');
      audio.setAttribute('aria-label',audio.title);
      const retry=()=>{silence();readMove(false);};
      const timeout=setTimeout(retry,3000);
      speech.addEventListener('voiceschanged',retry);
      cancelWait=()=>{
        clearTimeout(timeout);
        speech.removeEventListener('voiceschanged',retry);
        cancelWait=undefined;
      };
      return;
    }
    const voice=voices.find(v=>v.localService&&v.lang.toLowerCase().split(/[-_]/)[0]===lang);
    if(!voice){
      audioStatus.textContent=t('No local English voice available. Check your device speech settings.',
        'مفيش صوت عربي محلي متاح. راجع إعدادات النطق على جهازك.');
      return;
    }
    const m=moves[current]!;
    const narration=[white(m)?t('White','الأبيض'):t('Black','الأسود'),m.san,
      label(gameReviewAnnotation(m.classification).label),...(quizzing?[]:[detail.textContent]),mentor.querySelector('span')?.textContent,...(quizzing?[]:[reason.textContent])];
    const utterance=new win.SpeechSynthesisUtterance(narration.join('. ').replace(/[\u2066-\u2069]/g,''));
    utterance.voice=voice;
    utterance.lang=voice.lang;
    utterance.onend=utterance.onerror=(event:SpeechSynthesisEvent)=>{
      if(active!==utterance)return;
      active=undefined;
      silence();
      if(event.type==='error')audioStatus.textContent=t('Playback failed. Try again.','تعذّر تشغيل الصوت. حاول تاني.');
    };
    active=utterance;
    audioStatus.textContent='';
    audio.textContent=audio.title=t('Stop narration','أوقف الشرح الصوتي');
    audio.setAttribute('aria-label',audio.title);
    speech.speak(utterance);
  }
  coach.append(audio,audioStatus);
  let played=false;
  const sounds=moveAudio();
  const tools=el('div','','rg-tools');
  const compare=button('','',()=>{played=!played;jump(current);});
  const sound=button('♫',t('Move sounds','صوت النقلات'),()=>{
    const enabled=sound.getAttribute('aria-pressed')!=='true';
    sound.setAttribute('aria-pressed',String(enabled));
    try{win?.localStorage.setItem('morphy.reviewSound',String(enabled));}catch{/* session only */}
    sound.textContent=enabled?'♫':'♫ ×';
    if(!enabled)sounds.close();
  });
  let audible=false;
  try{audible=win?.localStorage.getItem('morphy.reviewSound')==='true';}catch{/* silent by default */}
  sound.setAttribute('aria-pressed',String(audible));
  sound.textContent=audible?'♫':'♫ ×';
  tools.append(compare,sound);
  const start=button(t('Start review','ابدأ المراجعة'),t('Start review','ابدأ المراجعة'),()=>{played=review.variant==='standard';jump(0);});
  start.classList.add('primary');
  const key=button('',t('Next critical move','النقلة الحرجة التالية'),()=>jump(moments.find(i=>i>current)??moments[0]!));
  key.hidden=!moments.length;
  const bar=el('div','','rg-nav');bar.dir='ltr';
  const first=button('⇤',t('First move','أول نقلة'),()=>jump(0));
  const previous=button('‹',t('Previous move','النقلة السابقة'),()=>jump(current-1));
  const play=button('▶',t('Play moves','تشغيل النقلات'),()=>{
    silence();
    if(timer!==undefined){stop();return;}
    if(current<0||current===last)visit(0);
    if(current===last)return;
    play.textContent='Ⅱ';play.setAttribute('aria-label',play.title=t('Pause','إيقاف مؤقت'));
    timer=setInterval(()=>{
      if(!root.isConnected||current>=last){stop();return;}
      advancing=true;
      try{visit(current+1);}finally{advancing=false;}
    },2200);
  });
  const next=button('›',t('Next move','النقلة التالية'),()=>jump(current+1));
  const end=button('⇥',t('Last move','آخر نقلة'),()=>jump(last));
  bar.append(first,previous,play,next,end);
  function stop(){
    clearInterval(timer);timer=undefined;play.textContent='▶';
    play.setAttribute('aria-label',play.title=t('Play moves','تشغيل النقلات'));
  }
  function jump(index:number){stop();if(index>=0&&index<=last)visit(index);}
  scrub.oninput=()=>jump(scrub.valueAsNumber);
  graph.onclick=e=>{
    const rect=graph.getBoundingClientRect();
    jump(Math.max(0,Math.min(last,Math.round(((e.clientX-rect.left)/rect.width*300-4)*last/292))));
  };
  function select(index:number,afterMove=false,emit=false){
    played=afterMove;
    tools.hidden=index<0;
    compare.hidden=review.variant!=='standard';
    compare.textContent=compare.title=played?t('Before move','قبل النقلة'):t('Play this move','اعرض النقلة');
    compare.setAttribute('aria-label',compare.title);
    root.classList.toggle('rg-playing',played);
    silence();
    audio.hidden=index<0||!speech||!win?.SpeechSynthesisUtterance;
    current=index;
    refreshMentor();
    if(!advancing||index===last)stop();
    first.disabled=previous.disabled=index<=0;
    next.disabled=end.disabled=index===last;
    play.disabled=last===0;
    start.hidden=index>=0;
    key.textContent=t('Critical moves','نقلات حرجة')+' · '+moments.length;
    marker.setAttribute('d',index<0?'':('M'+x(index)+' 0 v80'));
    scrub.value=String(Math.max(index,0));
    const m=moves[index];
    balance.hidden=!m;
    if(m){
      if(emit && played && sound.getAttribute('aria-pressed')==='true')sounds.play(m.san,m.classification);
      const before=played?m.assessment.after:m.assessment.before;
      const score='result' in before?0:(white(m)?1:-1)*before.evalValue;
      const scale=played?whiteScore(m):m.assessment.before.evalKind==='mate'?Math.sign(score):Math.tanh(score/400);
      meter.style.setProperty('--share',String(50+scale*50)+'%');
      value.textContent='result' in before?before.result:before.evalKind==='mate'?(score<0?'−':'')+'M'+Math.abs(score):
        (score>0?'+':'')+(score/100).toFixed(2);
      balance.title=played?t('After move · White’s perspective','بعد النقلة · من منظور الأبيض'):t('Position before the move · White’s perspective','قبل النقلة · من منظور الأبيض');
      value.setAttribute('aria-label',balance.title+' '+value.textContent);
    }
    if(!m){
      title.textContent=review.isPartial?t('Partial review','مراجعة جزئية'):t('Game overview','ملخص المباراة');
      detail.textContent=moments.length?t('Select a point to explore a move.','اختار نقطة على المنحنى عشان تراجع النقلة.'):t('No flagged mistakes in these moves.','مفيش أخطاء مسجّلة في النقلات دي.');
      evaluation.textContent='';scrub.setAttribute('aria-valuetext',title.textContent);return;
    }
    const a=gameReviewAnnotation(m.classification);
    const prefix=Math.ceil(m.ply/2)+(white(m)?'. ':'... ')+m.san;
    title.textContent='\u2066'+prefix+'\u2069 · \u2066'+a.symbol+'\u2069 '+label(a.label);
    scrub.setAttribute('aria-valuetext',title.textContent);
    const line=bestLine(m,review.variant);
    const best=line[0];
    const {before,after,centipawnLoss:loss}=m.assessment;
    const matched=m.assessment.bestMove===m.move;
    detail.textContent=best?(matched?t('The engine’s first choice.','النقلة دي اختيار المحرك الأول.'):
      t('Engine choice · ','اختيار المحرك · ')+'\u2066'+best+'\u2069'):t('No suggested move','لا توجد نقلة مقترحة');
    const hint=best?.endsWith('#')?t('delivers mate','بتعمل كش مات'):
      best?.endsWith('+')?t('gives check','بتعمل كش'):
      best?.includes('x')?t('captures material','بتاخد قطعة أو بيدق'):
      best?.startsWith('O-O')?t('castles the king','بتبيّت الملك'):null;
    const assessment=after.kind==='terminal'?t('The game ends here.','المباراة بتنتهي هنا.'):
      before.evalKind==='mate'&&before.evalValue>0&&!(after.evalKind==='mate'&&after.evalValue>0)?
        t('The engine no longer sees the forced mate.','المحرك ما بقاش شايف المات الإجباري بعد النقلة.'):
      after.evalKind==='mate'&&after.evalValue<0?t('The opponent now has forced mate.','الخصم عنده مات إجباري بعد النقلة.'):
      loss!==null&&loss>0?t('The evaluation fell by '+(loss/100).toFixed(2)+' pawns for the moving side.',
        'التقييم قلّ بمقدار '+(loss/100).toFixed(2)+' بيدق للطرف اللي لعب.'):
      t('Compare the position before and after this move.','قارن الوضع قبل النقلة وبعدها.');
    reason.textContent=assessment+(best&&hint?' \u2066'+best+'\u2069 '+hint+'.':'');
    variation.textContent=line.length>1?line.join('  →  '):'';
    const side=white(m)?t('White','الأبيض'):t('Black','الأسود');
    evaluation.textContent=t('For ','من منظور ')+side+' · \u2066'+before.evalLabel+' → '+(after.kind==='terminal'?after.result:after.evalLabel)+'\u2069'+
      ' · \u2066'+(index+1)+' / '+moves.length+'\u2069';
  }
  const navigate=(e:KeyboardEvent)=>{
    if(e.altKey||e.ctrlKey||e.metaKey||e.shiftKey||e.defaultPrevented||e.target===scrub)return;
    if(e.key!=='ArrowRight'&&e.key!=='ArrowLeft')return;
    e.preventDefault();
    jump(current+(e.key==='ArrowRight'?1:-1));
  };
  root.addEventListener('keydown',navigate);
  root.replaceChildren(scores,graph,balance,coach,mentor,start,bar,tools,key,explanation);
  root.hidden=false;select(-1);
  return {select,get played(){return played;},get quizzing(){return quizzing;},dispose(){
    options?.removeEventListener('change',changeMentor);
    sounds.close();root.classList.remove('rg-playing');root.removeEventListener('keydown',navigate);
    silence();stop();root.replaceChildren();root.hidden=true;
  }};
}
