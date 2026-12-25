import {Position} from '@chess-platform/core';
import type {GambitClient,RaceState} from '../api/client.js';
import {parsePlacement} from '../core/position.js';

export function mountPuzzleRace(root:HTMLElement,api:GambitClient,t:(ar:string,en:string)=>string,
  saved:string,remember:(code:string)=>void,retry:(fen:string)=>void){
  const doc=root.ownerDocument;
  const el=<K extends keyof HTMLElementTagNameMap>(tag:K,label='',cls='')=>{
    const node=doc.createElement(tag);node.textContent=label;node.className=cls;return node;
  };
  const button=(label:string,id:string,click:()=>void)=>{
    const node=el('button',label,'button');node.type='button';node.id=id;node.onclick=click;return node;
  };
  const lobby=el('div','','practice-side');
  const layout=el('div','','practice-layout');
  const board=el('div','','practice-board');board.dir='ltr';
  const side=el('div','','practice-side');
  const score=el('strong'),rival=el('strong'),time=el('output'),status=el('p'),error=el('p');
  score.id='race-score';rival.id='race-rival';status.id='race-status';
  status.role='status';error.role='alert';
  const input=el('input');input.dir='ltr';input.id='race-code';input.autocomplete='off';
  input.placeholder=t('رمز الدعوة','Invitation code');input.setAttribute('aria-label',input.placeholder);
  const host=button(t('أنشئ سباقًا','Create race'),'race-host',()=>request(()=>api.users.createRace()));
  const join=button(t('انضم بالرمز','Join with code'),'race-join',()=>{
    const code=input.value.trim();
    if(!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(code)){
      error.textContent=t('راجع رمز الدعوة','Check the invitation code');return;
    }
    request(()=>api.users.joinRace(code));
  });
  const resume=button(t('العودة إلى آخر سباق','Resume last race'),'race-resume',()=>request(()=>api.users.readRace(saved),'resume'));
  resume.hidden=!saved;
  const copy=button(t('انسخ الرمز','Copy code'),'race-copy',async()=>{
    try{await navigator.clipboard.writeText(input.value);copy.textContent=t('تم النسخ','Copied');}
    catch{input.select();}
  });
  copy.hidden=true;
  lobby.append(host,input,join,resume,copy);
  side.append(time,score,rival);
  root.append(el('p',t('كش مات في نقلة واحدة. نفس الألغاز للاعبين. لديك 90 ثانية أو 3 أخطاء. الدعوة صالحة 5 دقائق.',
    'Mate in one. Both players face the same puzzles. You have 90 seconds or three mistakes. Invitations last five minutes.')),
    lobby,status,error,layout);
  let current:RaceState|undefined,seq=0,closed=false,sending=false;
  let timer:ReturnType<typeof setTimeout>|undefined;
  function schedule(delay:number){
    clearTimeout(timer);
    timer=setTimeout(()=>{if(current&&!closed)request(()=>api.users.readRace(current!.code),'poll');},delay);
  }
  function showLobby(){
    current=undefined;
    host.hidden=join.hidden=input.hidden=input.readOnly=false;
    resume.hidden=!saved;copy.hidden=true;input.value='';
    copy.textContent=t('انسخ الرمز','Copy code');
  }
  async function request(load:()=>Promise<RaceState>,kind:'manual'|'resume'|'poll'='manual'){
    if(closed||sending)return;
    const token=++seq;
    clearTimeout(timer);
    sending=kind!=='poll';
    host.disabled=join.disabled=resume.disabled=sending;
    try{
      const state=await load();
      if(closed||seq!==token)return;
      error.textContent='';
      if(!current){saved=state.code;remember(saved);}
      const changed=current?.fen!==state.fen||current.index!==state.index;
      current=state;
      const waiting=state.phase==='waiting',done=state.phase==='finished';
      host.hidden=join.hidden=resume.hidden=true;input.readOnly=true;input.value=state.code;
      input.hidden=copy.hidden=!waiting;
      const seconds=Math.ceil(state.remainingMs/1000);
      status.textContent=waiting?t('أرسل الرمز إلى منافسك','Share this code privately'):
        state.phase==='countdown'?t('البداية خلال ','Starting in ')+seconds:
        done?state.score===state.rivalScore?t('تعادل','Draw'):state.score>state.rivalScore?t('فزت','You won'):t('فاز منافسك','Opponent won'):
        !state.fen?t('انتهت محاولاتك. في انتظار منافسك','No attempts left. Waiting for your opponent'):
        state.fen.includes(' b ')?t('الأسود يلعب','Black to move'):t('الأبيض يلعب','White to move');
      const points=(n:number,e:number)=>n+t(' نقطة · أخطاء ',' points · errors ')+e+'/3';
      score.textContent=t('أنت · ','You · ')+points(state.score,state.errors);
      rival.textContent=t('المنافس · ','Opponent · ')+points(state.rivalScore,state.rivalErrors);
      time.textContent=done?'':seconds+t(' ثانية',' s');
      if(changed){
        layout.replaceChildren();
        if(state.fen){draw(state);layout.append(board);}
        layout.append(side);
      }
      for(const old of side.querySelectorAll('button'))old.remove();
      if(done){
        state.missed?.forEach((fen,i)=>side.append(button(
          t('راجع الخطأ رقم ','Retry mistake ')+(i+1),'race-retry-'+i,()=>retry(fen))));
        showLobby();
      }else{
        schedule(state.phase==='countdown'?Math.min(1000,state.remainingMs+30):1000);
      }
    }catch(e){
      if(closed||seq!==token)return;
      const expired=e instanceof Error&&'status' in e&&e.status===404;
      if(current&&!expired){
        error.textContent=t('جارٍ تحديث حالة السباق…','Refreshing the race…');schedule(2000);
      }else{
        if(expired&&(kind==='resume'||current?.code===saved)){
          saved='';remember('');resume.hidden=true;
        }
        error.textContent=t('السباق غير متاح. راجع الرمز أو عد إلى سباقك الحالي.','Race unavailable. Check the code or resume your active race.');
        if(current){layout.replaceChildren();status.textContent='';showLobby();}
      }
    }finally{
      if(seq===token){sending=false;host.disabled=join.disabled=resume.disabled=false;}
    }
  }
  function draw(state:RaceState,selected=''){
    const pos=Position.fromFen(state.fen);
    const moves=pos.legalMoves().map(m=>pos.toUci(m));
    const pieces=parsePlacement(state.fen);
    board.dataset.fen=state.fen;
    board.replaceChildren();
    for(let i=0;i<64;i++){
      const j=state.fen.includes(' b ')?63-i:i;
      const sq='abcdefgh'[j%8]!+(8-Math.floor(j/8));
      const piece=pieces.get(sq);
      const cell=el('button','','practice-cell');cell.type='button';
      cell.dataset.square=sq;cell.setAttribute('aria-label',sq+(piece?' '+piece.color+piece.role:''));
      if((i+Math.floor(i/8))%2)cell.classList.add('dark');
      if(piece)cell.append(el('span','','cb-piece cb-p-'+piece.color+piece.role));
      if(sq===selected)cell.classList.add('selected');
      const move=selected+sq;
      if(moves.includes(move))cell.classList.add('target');
      cell.onclick=()=>{
        if(sending||closed||current?.index!==state.index||current.fen!==state.fen)return;
        if(moves.includes(move))void request(()=>api.users.answerRace(state.code,state.index,move));
        else{
          draw(state,sq!==selected&&moves.some(m=>m.startsWith(sq))?sq:'');
          board.querySelector<HTMLButtonElement>('[data-square="'+sq+'"]')?.focus();
        }
      };
      board.append(cell);
    }
  }
  return ()=>{closed=true;clearTimeout(timer);};
}
