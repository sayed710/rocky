import { mentorTip } from './mentor.js';
import { moveAudio } from './move-sounds.js';
import { GRADE_COLORS, NEUTRAL_GRADE, gradeMark } from '../ui/grade-mark.js';
import type { GameReviewMove, GameReviewResponse } from '../api/models.js';
import { gameReviewAnnotation } from './game-review-annotation.js';
import { reviewActions, type ReviewStage } from './review-actions.js';
import { reviewSummary } from './review-summary.js';
import { lineSteps } from './review-tactics.js';
import { keyClasses, keyMoments, moveReason, reviewErrors, whiteEvaluation, whiteToMove as white } from './review-walk.js';

function bestLine(move:GameReviewMove,variant:string):string[] {
  const {bestMove:best,bestLine:line}=move.assessment;
  if(!best)return [];
  const steps=variant==='standard'?lineSteps(move.fenBefore,line[0]===best?line:[best]):[];
  return steps.length?steps.map(step=>step.san):[best];
}

export function mountReviewGuide(root:HTMLElement, review:GameReviewResponse, ar:boolean,
    label:(value:string)=>string, visit:(index:number)=>void, onQuiz:()=>void,
    finish:()=>void, stage:ReviewStage, names?:Parameters<typeof reviewSummary>[4]){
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
  const moments=keyMoments(moves);
  const summary=reviewSummary(doc,review,ar,label,names);
  const chip=el('strong','','rg-chip');chip.dir='ltr';
  const graph=el('div','','rg-graph');graph.dir='ltr';
  const svg=(tag:string,attrs:Record<string,string>)=>{
    const n=doc.createElementNS('http://www.w3.org/2000/svg',tag);
    for(const [k,v] of Object.entries(attrs))n.setAttribute(k,v);
    return n;
  };
  const plot=svg('svg',{viewBox:'0 0 300 80',preserveAspectRatio:'none','aria-hidden':'true'});
  // Insets keep the first, last and winning dots whole inside the 300 by 80 plot.
  const EDGE=7,SPAN=300-2*EDGE,SWING=33;
  const x=(i:number)=>last===0?150:EDGE+i*SPAN/last;
  const y=(i:number)=>40-whiteEvaluation(moves[i]!,true).score*SWING;
  const points=moves.map((_,i)=>x(i)+','+y(i)).join(' ');
  // A zero-length round stroke that ignores the plot's stretching stays a true circle at any width.
  const spot=(cls:string,colour:string)=>svg('path',{class:cls,stroke:colour,'stroke-linecap':'round','vector-effect':'non-scaling-stroke'});
  const place=(i:number)=>'M'+x(i)+' '+y(i)+'h0';
  const colourOf=(i:number)=>GRADE_COLORS[moves[i]!.classification]??NEUTRAL_GRADE;
  const marker=svg('path',{class:'rg-marker','vector-effect':'non-scaling-stroke'});
  plot.append(svg('polygon',{class:'rg-white',points:'0,80 0,'+y(0)+' '+points+' 300,'+y(last)+' 300,80'}),
    svg('path',{class:'rg-level',d:'M0 40H300','vector-effect':'non-scaling-stroke'}),marker);
  moves.forEach((m,i)=>{
    if(!keyClasses.has(m.classification))return;
    const node=spot('rg-dot',colourOf(i));node.setAttribute('d',place(i));plot.append(node);
  });
  const halo=spot('rg-halo','#fff'),here=spot('rg-here','');
  plot.append(halo,here);
  const scrub=el('input');scrub.type='range';scrub.min='0';scrub.max=String(last);scrub.value='0';
  scrub.setAttribute('aria-label',t('Explore evaluations','تصفّح تقييم النقلات'));
  graph.append(plot,scrub);
  const badge=el('span','','rg-badge'),title=el('strong'),sentence=el('p'),detail=el('div'),evaluation=el('small');
  badge.setAttribute('aria-hidden','true');
  const mentor=el('div','','mentor-tip');
  const options=doc.getElementById('mentor-options');
  // An open quiz owns the answer: nothing else in the guide may show or say it until it is solved.
  const solved=new Set<number>();
  let quizzing=false;
  const setQuizzing=(open:boolean)=>{
    quizzing=open;
    const m=moves[current];
    insight.hidden=open || !m;
    actions.offer(m && review.variant==='standard' && reviewErrors.has(m.classification)?m:undefined,open);
  };
  const refreshMentor=()=>{
    const m=moves[current],index=current;
    // A brilliant or great move is praised, never answered with another candidate.
    if(m && review.variant==='standard' && !(keyClasses.has(m.classification)&&!reviewErrors.has(m.classification))){
      setQuizzing(mentorTip(mentor,m,bestLine(m,review.variant),ar,solved.has(index)?undefined:()=>{
        solved.add(index);silence();setQuizzing(false);onQuiz();
      }));
    }else{mentor.replaceChildren();mentor.hidden=true;setQuizzing(false);}
  };
  const changeMentor=()=>{
    silence();
    if(actions.busy){visit(current);return;}
    refreshMentor();onQuiz();
  };
  options?.addEventListener('change',changeMentor);
  const coach=el('div','','rg-coach'),head=el('div','','rg-head'),spoken=el('div');
  // Only the verdict is announced; the engine line and the audio status are there to be opened.
  spoken.setAttribute('aria-live','polite');
  head.append(badge,title,chip);
  spoken.append(head,sentence);
  const insight=el('details'),variation=el('div');
  variation.dir='ltr';
  insight.append(el('summary',t('Engine line','تفرّع المحرك')),detail,variation,evaluation);
  coach.append(spoken,insight);
  const actions=reviewActions(root,ar,stage,{
    enter(){silence();stop();showEvaluation(false,true);},
    back(){visit(current);},
    solve(){solved.add(current);setQuizzing(false);},
    refocus(){key.focus({preventScroll:true});},
  });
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
      label(gameReviewAnnotation(m.classification).label),sentence.textContent,...(quizzing?[]:[detail.textContent]),mentor.querySelector('span')?.textContent];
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
  const start=button(t('Start review','ابدأ المراجعة'),t('Start review','ابدأ المراجعة'),()=>{
    played=review.variant==='standard';jump(moments[0]!);
    root.scrollIntoView?.({block:'nearest'});key.focus({preventScroll:true});
  });
  start.classList.add('primary','rg-start');
  const walk=el('div','','rg-walk'),progress=el('small');
  const key=button('','',()=>{
    const stop=moments.find(i=>i>current);
    if(stop!==undefined){jump(stop);return;}
    finish();summary.querySelector('.rs-coach')?.scrollIntoView?.({block:'nearest'});start.focus({preventScroll:true});
  });
  key.classList.add('primary');
  walk.append(key,progress);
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
    jump(Math.max(0,Math.min(last,Math.round(((e.clientX-rect.left)/rect.width*300-EDGE)*last/SPAN))));
  };
  function showEvaluation(after:boolean,best=false){
    const m=moves[current];
    if(!m)return;
    chip.textContent=whiteEvaluation(m,after).text;
    chip.title=best?t('With best play · White’s perspective','مع أفضل لعب · من منظور الأبيض'):
      after?t('After move · White’s perspective','بعد النقلة · من منظور الأبيض'):
      t('Position before the move · White’s perspective','قبل النقلة · من منظور الأبيض');
    chip.setAttribute('role','img');
    chip.setAttribute('aria-label',chip.title+' '+chip.textContent);
  }
  function select(index:number,afterMove=false,emit=false){
    actions.reset();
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
    summary.hidden=index>=0;
    coach.hidden=walk.hidden=index<0;
    const done=index>=last;
    key.textContent=done?t('Summary','الملخص'):t('Next','التالي');
    key.setAttribute('aria-label',done?t('Summary','الملخص'):t('Next key moment','التالي، النقلة المهمة الجاية'));
    progress.textContent=t('Key moments ','النقلات المهمة ')+'\u2066'+moments.filter(i=>i<=index).length+' / '+moments.length+'\u2069';
    marker.setAttribute('d',index<0?'':('M'+x(index)+' 0v80'));
    for(const node of [halo,here])node.setAttribute('d',index<0?'':place(index));
    for(const node of [marker,here])node.setAttribute('stroke',index<0?'none':colourOf(index));
    scrub.value=String(Math.max(index,0));
    const m=moves[index];
    if(!m){scrub.setAttribute('aria-valuetext',t('Game overview','ملخص المباراة'));return;}
    if(emit && played && sound.getAttribute('aria-pressed')==='true')sounds.play(m.san,m.classification);
    showEvaluation(played);
    const a=gameReviewAnnotation(m.classification);
    badge.replaceChildren(gradeMark(doc,a.tone));
    title.textContent='\u2066'+Math.ceil(m.ply/2)+(white(m)?'. ':'... ')+m.san+'\u2069 · '+label(a.label);
    scrub.setAttribute('aria-valuetext',title.textContent);
    sentence.textContent=moveReason(review,index,ar);
    const line=bestLine(m,review.variant);
    const best=line[0];
    const {before,after}=m.assessment;
    detail.textContent=best?t('Engine choice · ','اختيار المحرك · ')+'\u2066'+best+'\u2069':t('No suggested move','لا توجد نقلة مقترحة');
    variation.textContent=line.length>1?line.join('  →  '):'';
    const side=white(m)?t('White','الأبيض'):t('Black','الأسود');
    evaluation.textContent=t('For ','من منظور ')+side+' · \u2066'+before.evalLabel+' → '+(after.kind==='terminal'?after.result:after.evalLabel)+'\u2069';
  }
  const navigate=(e:KeyboardEvent)=>{
    if(e.altKey||e.ctrlKey||e.metaKey||e.shiftKey||e.defaultPrevented||e.target===scrub)return;
    if(e.key!=='ArrowRight'&&e.key!=='ArrowLeft')return;
    e.preventDefault();
    jump(current+(e.key==='ArrowRight'?1:-1));
  };
  root.addEventListener('keydown',navigate);
  root.replaceChildren(summary,graph,start,coach,actions.panel,actions.row,walk,mentor,bar,tools);
  root.hidden=false;select(-1);
  return {select,get played(){return played;},get quizzing(){return quizzing||actions.asking;},get busy(){return actions.busy;},dispose(){
    actions.reset();
    options?.removeEventListener('change',changeMentor);
    sounds.close();root.classList.remove('rg-playing');root.removeEventListener('keydown',navigate);
    silence();stop();root.replaceChildren();root.hidden=true;
  }};
}
