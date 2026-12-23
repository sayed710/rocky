import type { GameReviewMove } from '../api/models.js';

const mentors=[
  ['lyra','Lyra','ليلى','Tactics','تكتيك'],
  ['omar','Omar','عمر','Counterplay','رد الخصم'],
  ['nour','Nour','نور','Quiz','تحدّي'],
  ['off','Off','إيقاف','Analysis only','تحليل فقط']
] as const;

export function mentorSettings(doc:Document,ar:()=>boolean){
  const root=doc.getElementById('mentor-options');
  if(!root)return ()=>{};
  const select=(id:string)=>{
    root.dataset.coach=id;
    for(const b of root.querySelectorAll('button'))b.setAttribute('aria-pressed',String(b.value===id));
    root.dispatchEvent(new Event('change'));
  };
  const draw=()=>{
    root.replaceChildren(...mentors.map(([id,en,name,theme,arabic])=>{
      const b=doc.createElement('button');b.type='button';b.value=id;
      if(id!=='off'){
        const img=doc.createElement('img');img.alt='';img.src='/morphy/'+id+'.svg';b.append(img);
      }
      const subtitle=doc.createElement('small');subtitle.textContent=ar()?arabic:theme;
      b.append(ar()?name:en,subtitle);
      b.onclick=()=>{
        select(id);
        try{doc.defaultView?.localStorage.setItem('morphy.mentor',id);}catch{/* device storage unavailable */}
      };
      return b;
    }));
    select(root.dataset.coach??'lyra');
  };
  try{
    const saved=doc.defaultView?.localStorage.getItem('morphy.mentor');
    if(saved && mentors.some(m=>m[0]===saved))root.dataset.coach=saved;
  }catch{/* fall back to tactics */}
  draw();
  const observer=new MutationObserver(draw);
  observer.observe(doc.documentElement,{attributes:true,attributeFilter:['lang']});
  return ()=>{observer.disconnect();root.replaceChildren();};
}

/** Fill the coach's tip. While a quiz is open (`onSolved` was passed and the move has a better answer)
 * this returns true, and the caller must keep the answer off every other surface. */
export function mentorTip(host:HTMLElement,move:GameReviewMove,line:string[],ar:boolean,onSolved?:()=>void):boolean{
  const doc=host.ownerDocument,t=(en:string,arabic:string)=>ar?arabic:en;
  const id=doc.getElementById('mentor-options')?.dataset.coach??'lyra';
  host.replaceChildren();host.hidden=id==='off';
  if(host.hidden)return false;
  const mentor=mentors.find(m=>m[0]===id)??mentors[0];
  const img=doc.createElement('img');img.alt='';img.src='/morphy/'+mentor[0]+'.svg';
  const body=doc.createElement('div'),name=doc.createElement('strong'),tip=doc.createElement('span');
  name.textContent=ar?mentor[2]:mentor[1];body.append(name,tip);host.append(img,body);
  const best=line[0],reply=line[1];
  const san=(s:string)=>'\u2066'+s+'\u2069';
  const same=move.assessment.bestMove===move.move;
  if(!best){tip.textContent=t('No engine line available for this move.','مفيش تفرّع متاح للنقلة دي.');return false;}
  if(onSolved && id==='nour'&&!same && best!==move.san){
    tip.textContent=t('Which move did the engine prefer in the previous position?','من الوضع السابق، المحرك فضّل أنهي نقلة؟');
    const choices=doc.createElement('div');choices.dir='ltr';
    const result=doc.createElement('span');result.setAttribute('role','status');
    for(const option of [best,move.san].sort()){
      const btn=doc.createElement('button');btn.type='button';btn.className='button';btn.textContent=option;
      btn.onclick=()=>{
        result.textContent=option===best?t('✓ Correct','✓ صح'):t('Try again','جرّب تاني');
        if(option===best)onSolved();
      };
      choices.append(btn);
    }
    body.append(choices,result);return true;
  }
  if(id==='omar'||id==='nour'){
    tip.textContent=reply?t('After '+san(best)+', prepare for '+san(reply)+'.','بعد '+san(best)+' استعد لرد '+san(reply)+'.'):
      t('After '+san(best)+', check the opponent’s forcing moves.','بعد '+san(best)+' دور على كشّات الخصم وأخذه للقطع.');
    if(line[2])tip.textContent+=t(' Compare the follow-up '+san(line[2])+'.',' قارن ده بالمتابعة '+san(line[2])+'.');
    return false;
  }
  const square=best.match(/[a-h][1-8]/)?.[0];
  const focus=best.endsWith('#')?t('Checkmate','كش مات'):best.endsWith('+')?t('Check','كش'):
    best.includes('x')?t('Capture','أخذ'):best.startsWith('O-O')?t('Castling','تبييت'):t('Candidate move','نقلة مرشّحة');
  tip.textContent=focus+' · '+san(best)+' '+(same?t('matches the engine.','اختيار المحرك.'):t('instead of ','بدل ')+san(move.san)+'.');
  if(square&&!best.endsWith('#'))tip.textContent+=t(' Who controls '+san(square)+' after the move?',' مين بيسيطر على '+san(square)+' بعد النقلة؟');
  return false;
}
