import { dateLocale } from '../i18n/metadata.js';
import { Position, dailySeed } from '@chess-platform/core';
import {boardMarks} from '../ui/board-marks.js';
import {dailyCalendar,streak,type Progress} from './daily-calendar.js';
import type { GambitClient } from '../api/client.js';
import type { I18n } from '../i18n/index.js';
import { parsePlacement } from '../core/position.js';
import { miniBoard } from './mini-board.js';
import { edgeMate, parseLine } from './practice.js';
import { combinations } from './combinations.js';
import { puzzleNote } from './puzzle-notes.js';
import { bankRecord, parseBank } from './puzzle-bank.js';
import { themeOptions } from './puzzle-words.js';
import { loadPuzzles, puzzleQueue, solutionText, type Puzzle } from './puzzle-library.js';
import { lessonId, lessons } from './lessons.js';
import { mountPuzzleRace } from './puzzle-race.js';
import { trainingLink } from './training-bar.js';
import { didExercise } from './training-day.js';

type Player = {userId:string;handle:string}|null;

export function mountTraining(doc:Document,api:GambitClient,i18n:I18n){
  const hub=doc.getElementById('training-hub');
  const dialog=doc.getElementById('training-panel') as HTMLDialogElement|null;
  if(!hub||!dialog)return {puzzles(){},daily:{open(){},solved:()=>Promise.resolve(false)},session(_p:Player){},dispose(){}};
  const t=(ar:string,en:string)=>i18n.locale==='ar'?ar:en;
  const el=<K extends keyof HTMLElementTagNameMap>(tag:K,text='',cls='')=>{
    const node=doc.createElement(tag);node.textContent=text;node.className=cls;return node;
  };
  const button=(text:string,fn:()=>void,cls='button')=>{
    const b=el('button',text,cls);b.type='button';b.onclick=fn;return b;
  };
  let player:Player=null, timer:ReturnType<typeof setInterval>|undefined, generation=0;
  const key=(name:string)=>'morphy.practice.'+(player?.userId??'guest')+'.'+name;
  function read(k:string){try{return localStorage.getItem(key(k))??'';}catch{return '';}}
  function save(k:string,v:string){try{localStorage.setItem(key(k),v);return true;}catch{return false;}}
  const syncError=()=>t('تعذّرت المزامنة. أعد فتح النافذة لتحميل أحدث نسخة.','Could not sync. Reopen to load the latest version.');
  // Keep pre-sync local data intact. Import once per device, never on subsequent reloads.
  async function collection<T>(kind:'library'|'stars',local:T[],id:(entry:T)=>string){
    const owner=player?.userId;
    if(!owner)throw new Error('sign in required');
    const check=()=>{if(owner!==player?.userId||owner!==api.session.current?.user.id)throw new Error('account changed');};
    const marker=kind+'.imported';
    check();
    let snapshot=await api.users.collection<T>(kind);
    check();
    const write=async(items:T[])=>{
      check();
      if(kind==='library'){
        if(items.length>250)throw new Error('library full');
        const keep=new Set(items.map(id));
        const existing=new Set(snapshot.items.map(id));
        const removeNames=snapshot.items.map(id).filter(name=>!keep.has(name));
        const additions=items.filter(entry=>!existing.has(id(entry))).reverse();
        // A single line fits the request ceiling even at 1501 positions.
        // Import from oldest to newest so prepending preserves the display order.
        for(let i=0;i<Math.max(1,additions.length);i++){
          check();
          const removed=i===0?removeNames:[];
          const change=await api.users.collection<T>(kind,{revision:snapshot.revision,
            items:additions.slice(i,i+1),removeNames:removed});
          const replace=new Set([...removed,...change.items.map(id)]);
          snapshot={revision:change.revision,items:[...change.items,...snapshot.items.filter(e=>!replace.has(id(e)))]};
        }
      }else snapshot=await api.users.collection(kind,{revision:snapshot.revision,items});
      check();
    };
    if(!read(marker)){
      const keys=new Set(snapshot.items.map(id));
      const extra=local.filter(item=>!keys.has(id(item)));
      if(extra.length){
        try{await write([...snapshot.items,...extra]);}
        catch{check();return {items:snapshot.items,write,importFailed:true,current:()=>snapshot.items};}
      }
      save(marker,'1');
    }
    return {items:snapshot.items,write,current:()=>snapshot.items};
  }
  let disposeRace:(()=>void)|undefined;
  let disposeMarks:(()=>void)|undefined;
  function clear(){
    disposeMarks?.();disposeMarks=undefined;
    disposeRace?.();disposeRace=undefined;
    generation++;clearInterval(timer);dialog!.replaceChildren();
  }
  const today=()=>Math.floor(Date.now()/86400000);
  let unsavedDays:Progress|undefined;
  let verifiedDay:number|undefined;
  function localDays():Progress{
    const days:Progress=new Map();
    const last=Number(read('day'));
    if(Number.isSafeInteger(last)&&last>0){
      const n=Math.max(1,Math.min(10000,Number(read('streak'))||1));
      for(let i=0;i<n;i++)days.set(last-i,true);
    }
    try{
      const entries:unknown=JSON.parse(read('calendar'));
      if(Array.isArray(entries))for(const row of entries){
        if(Array.isArray(row)&&Number.isSafeInteger(row[0])&&typeof row[1]==='boolean')days.set(row[0],row[1]);
      }
    }catch{/* No calendar saved yet. */}
    if(!player)for(const [day,onTime] of unsavedDays??[])days.set(day,onTime);
    return days;
  }
  const dailyLabel=()=>t('لغز اليوم','Daily puzzle');
  async function openDaily(day?:number){
    const owner=player?.userId;
    if(!owner){
      const now=today();
      const chosen=day!==undefined&&day<=now&&day>now-365?day:now;
      practice('daily',dailyLabel(),{calendar:{day:chosen,now,days:localDays()}});return;
    }
    open(dailyLabel());
    const token=generation;
    const message=el('p',t('جارٍ تحميل التقويم…','Loading calendar…'));dialog!.append(message);
    try{
      const data=await api.users.daily();
      if(token!==generation||!dialog!.open||player?.userId!==owner)return;
      const days:Progress=new Map(data.days.map(entry=>[entry.day,entry.onTime]));
      verifiedDay=days.get(data.today)?data.today:undefined;
      const chosen=day!==undefined&&day<=data.today&&day>data.today-365?day:data.today;
      practice('daily',dailyLabel(),{calendar:{day:chosen,now:data.today,days}});
    }catch{
      if(token!==generation)return;
      message.textContent=syncError();
      dialog!.append(button(t('حاول مجددًا','Try again'),()=>void openDaily(day)));
    }
  }
  function open(label:string){
    clear();
    const header=el('div','','practice-top');
    const heading=el('h2',label);heading.id='training-title';
    header.append(heading,button(t('إغلاق','Close'),()=>dialog!.close()));
    dialog!.append(header);dialog!.showModal();
  }
  async function history(opponent=''){
    if(!player)return;
    open(t('أرشيف المباريات','Game archive'));
    const token=generation;
    const status=el('p',t('جارٍ التحميل…','Loading…'));
    const lookup=el('form','','practice-top');
    const name=el('input');
    name.placeholder=t('اسم الخصم بالكامل','Exact opponent handle');
    name.setAttribute('aria-label',name.placeholder);
    name.value=opponent;
    const submit=el('button',t('بحث','Search'),'button');submit.type='submit';
    lookup.onsubmit=e=>{e.preventDefault();void history(name.value.trim());};
    lookup.append(name,submit);
    if(opponent)lookup.append(button(t('عرض الكل','Show all'),()=>void history()));
    const record=el('p');
    dialog!.append(lookup,record,status);
    try{
      const handle=player.handle,pageSize=50;
      const [first,totals,favorites]=await Promise.all([api.users.games(handle,{limit:pageSize+1,opponent}),
        api.users.record(handle,opponent).catch(()=>null),
        collection('stars',read('stars').split(',').filter(Boolean),s=>s).catch(()=>null)]);
      if(token!==generation||!player)return;
      const id=player.userId;
      const games=first.slice(0,pageSize);
      if(totals){
        const {wins,draws,losses}=totals;
        record.textContent=(opponent?t('ضد ','Against ')+opponent:t('كل المباريات المكتملة','All completed games'))+
          ' · '+wins+t(' فوز',' wins')+' · '+draws+t(' تعادل',' draws')+' · '+losses+t(' خسارة',' losses');
      }else record.textContent=t('تعذّر تحميل الإجمالي','Totals unavailable');
      const summarize=()=>{status.textContent=t('المباريات المحمّلة ','Games loaded ')+games.length;};
      summarize();
      if(!favorites||favorites.importFailed)dialog!.append(el('p',syncError()));
      const starred=new Set(favorites?.items);
      let saving=false;
      const list=el('div'),filter=el('select'),search=el('input');
      search.placeholder=t('بحث بالتاريخ أو النوع أو النتيجة','Date, variant or result');
      search.setAttribute('aria-label',search.placeholder);
      filter.setAttribute('aria-label',t('تصفية المباريات','Filter games'));
      for(const text of [t('الكل','All'),t('المفضلة','Favorites'),...new Set(games.map(g=>g.speed))])filter.append(el('option',text));
      const draw=()=>{
        list.replaceChildren();
        for(const g of games){
          if(filter.selectedIndex===1&&!starred.has(g.id)||filter.selectedIndex>1&&filter.value!==g.speed)continue;
          const other=g.whiteId===id?g.blackId:g.whiteId;
          const label=[g.opponentHandle??(other?t('لاعب','Player'):t('الحاسوب','Computer')),
            g.startedAt.slice(0,10),g.speed,g.variant,g.result??'…'].join(' · ');
          if(!label.toLowerCase().includes(search.value.trim().toLowerCase()))continue;
          const row=el('div','','practice-top');
          const link=el('a',label);link.href='/game/'+encodeURIComponent(g.id);link.dir='ltr';
          const star=button(starred.has(g.id)?'★':'☆',async()=>{
            if(saving)return;
            saving=true;star.disabled=true;
            const next=new Set(starred);
            if(next.has(g.id))next.delete(g.id);else next.add(g.id);
            try{
              if(!favorites)return;
              await favorites.write([...next]);
              if(token!==generation)return;
              if(next.has(g.id))starred.add(g.id);else starred.delete(g.id);
              draw();
            }catch{status.textContent=syncError();}
            finally{saving=false;star.disabled=false;}
          });
          if(!favorites)star.disabled=true;
          star.setAttribute('aria-pressed',String(starred.has(g.id)));
          star.setAttribute('aria-label',t('المفضلة','Favorite')+' '+label);
          row.append(link,star);list.append(row);
        }
        if(!list.childElementCount)list.append(el('p',t('لا توجد نتائج','No results')));
      };
      const more=button(t('تحميل مباريات أقدم','Load older games'),async()=>{
        const before=games.at(-1)?.id;
        if(!before||more.disabled)return;
        more.disabled=true;
        try{
          const next=await api.users.games(handle,{limit:pageSize+1,before,opponent});
          if(token!==generation)return;
          const speeds=new Set(games.map(g=>g.speed));
          for(const game of next.slice(0,pageSize)){
            games.push(game);
            if(!speeds.has(game.speed)){filter.append(el('option',game.speed));speeds.add(game.speed);}
          }
          more.hidden=next.length<=pageSize;
          summarize();draw();
        }catch{if(token===generation)status.textContent=t('تعذّر تحميل المباريات الأقدم. حاول مجددًا.','Could not load older games. Try again.');}
        finally{more.disabled=false;}
      });
      more.hidden=first.length<=pageSize;
      filter.onchange=draw;search.oninput=draw;dialog!.append(search,filter,list,more);draw();
    }catch(error){
      if(token!==generation)return;
      status.textContent=opponent&&error instanceof Error&&'status' in error&&error.status===404?
        t('لا يوجد لاعب بهذا الاسم','Player not found'):t('تعذّر تحميل الأرشيف','Could not load archive');
    }
  }
  type Attempt={at:number;seed:number;kind:'mate'|'combo';result:'solved'|'assisted'|'missed'};
  let temporaryAttempts:Attempt[]|undefined;
  const storageWarning=()=>t('تعذّر الحفظ على الجهاز. المحاولات الجديدة متاحة في الذاكرة مؤقتًا فقط.',
    'Device storage unavailable. New attempts are only held in memory for now.');
  const historyLabel=()=>t('سجل الألغاز','Puzzle history');
  function attemptsLog():Attempt[]{
    if(temporaryAttempts)return temporaryAttempts;
    try{
      const rows:unknown=JSON.parse(read('attempts'));
      if(!Array.isArray(rows))return [];
      return rows.slice(0,50).filter(a=>a&&Number.isInteger(a.seed)&&a.seed>=0&&a.seed<=0xffffffff&&
        (a.kind==='mate'||(a.kind==='combo'&&a.seed<combinations.length))&&
        ['solved','assisted','missed'].includes(a.result)&&Number.isSafeInteger(a.at)&&a.at>0&&a.at<=8640000000000000);
    }catch{return [];}
  }
  function puzzleHistory(){
    open(historyLabel());
    dialog!.append(el('p',t('آخر 50 محاولة على هذا الجهاز','Last 50 attempts on this device')));
    const log=attemptsLog();
    if(temporaryAttempts)dialog!.append(el('p',storageWarning()));
    if(!log.length)dialog!.append(el('p',t('لا توجد محاولات بعد','No attempts yet')));
    for(const entry of log){
      const row=el('div','','practice-top');
      const result={solved:t('حل صحيح','Solved'),assisted:t('بمساعدة','Assisted'),missed:t('محاولة خاطئة','Missed')}[entry.result];
      const label=entry.kind==='combo'?t('مات في نقلتين','Mate in two'):t('مات في نقلة','Mate in one');
      const date=new Date(entry.at).toLocaleString(dateLocale(i18n.locale),{dateStyle:'short',timeStyle:'short'});
      row.append(el('span',[date,label,result].join(' · ')),
        button(t('أعد المحاولة','Retry'),()=>practice('replay',label,{replay:entry})));
      dialog!.append(row);
    }
  }
  const catalog=doc.getElementById('training-catalog');
  // Keep data in reading order inside Arabic paragraphs.
  const ltr=(value:string)=>i18n.locale==='ar'?'\u2066'+value+'\u2069':value;
  // Store both sets together so a full device cannot persist half an update.
  let temporaryBank:string|undefined;
  let temporaryLessons:string|undefined;
  const completedLessons=()=>new Set((temporaryLessons??read('lessons')).split(',').filter(Boolean));
  function bankProgress(){
    const {solved,missed,played}=parseBank(temporaryBank??read('bankProgress'),read('bankSolved'),read('bankMissed'));
    return {solved:new Set(solved),missed:new Set(missed),played:new Set(played)};
  }
  const puzzlePage=doc.getElementById('puzzle-page');
  const launchLibrary=()=>{doc.defaultView?.open('/puzzles/library','_blank','noopener');};
  let activePage=false;
  const previousTitle=doc.title;
  let refreshPage:((accountChanged:boolean)=>void)|undefined;
  function puzzleHeading(label:string){
    clear();
    const heading=el('h1',label);
    heading.id='puzzle-title';
    const home=el('a',t('العودة للرئيسية','Back home'));
    home.href='/';
    const top=el('div','','practice-top');
    top.append(heading,home);
    puzzlePage!.replaceChildren(top);
    doc.title=label+' · Morphy';
  }
  async function library(autoStart=false,selection?:[string,string,boolean]){
    refreshPage=()=>void library(autoStart,selection);
    if(!puzzlePage)return;
    const label=t('مكتبة الألغاز','Puzzle library');
    puzzleHeading(label);
    const token=generation;
    const loading=el('p',t('جارٍ تحميل الألغاز…','Loading puzzles…'));
    puzzlePage.append(loading);
    let rows:Puzzle[];
    try{rows=await loadPuzzles();}catch{
      if(token!==generation)return;
      loading.textContent=t('تعذّر تحميل الألغاز','Could not load puzzles');
      puzzlePage.append(button(t('حاول مجددًا','Retry'),()=>void library()));
      return;
    }
    if(token!==generation)return;
    const {solved,missed}=bankProgress();
    if(temporaryBank!==undefined)puzzlePage.append(el('p',storageWarning()));
    const filters=el('div','','bank-filters');
    const filter=(title:string,options:readonly (readonly [string,string,string])[])=>{
      const field=el('label',title);
      const select=el('select');
      for(const [v,ar,en] of options){
        const opt=el('option',t(ar,en));opt.value=v;select.append(opt);
      }
      field.append(select);filters.append(field);return select;
    };
    const level=filter(t('المستوى','Level'),[
      ['','كل المستويات','All levels'],['1','مبتدئ · أقل من 1100','Beginner · under 1100'],
      ['2','متوسط · \u20661100–1499\u2069','Intermediate · 1100–1499'],['3','متقدم · \u20661500–1899\u2069','Advanced · 1500–1899'],
      ['4','خبير · 1900 فأعلى','Expert · 1900+']]);
    const theme=filter(t('الموضوع','Theme'),[]);
    theme.replaceChildren(...themeOptions(doc,i18n.locale==='ar'));
    const review=el('input');review.type='checkbox';
    const reviewLabel=el('label',t('راجع أخطائي','Practice my mistakes'));reviewLabel.prepend(review);
    filters.append(reviewLabel);
    const count=el('p');count.setAttribute('role','status');
    const start=button(t('ابدأ التدريب','Start practice'),()=>practice('bank',label,{bank:queue,topic:theme.value}));
    let queue:Puzzle[]=[];
    const refresh=()=>{
      queue=puzzleQueue(rows,level.value,theme.value,review.checked,solved,missed);
      start.disabled=!queue.length;
      count.textContent=queue.length?t('ألغاز في الجولة · ','Puzzles in set · ')+queue.length:
        t('لا توجد ألغاز بهذه الاختيارات. جرّب تغيير الفلتر.','No matches. Try another filter.');
    };
    filters.onchange=refresh;
    const last=selection??read('bankFilters').split(',');
    review.checked=selection?.[2]??false;
    refreshPage=changed=>void library(false,changed?undefined:[level.value,theme.value,review.checked]);
    level.value=last[0]??'';theme.value=last[1]??'';
    const source=el('a','Lichess · CC0');source.href='https://database.lichess.org/#puzzles';
    source.target='_blank';source.rel='noopener noreferrer';
    loading.textContent=t('حللت دون مساعدة · ','Solved unaided · ')+ltr(solved.size+' / '+rows.length)+
       t(' · للمراجعة ',' · To review ')+missed.size;
    start.addEventListener('click',()=>save('bankFilters',[level.value,theme.value].join(',')));
    const info=el('p',t('التقدم محفوظ في هذا المتصفح. تقييم الألغاز من ','Progress is local to this browser. Puzzle ratings from '));
    info.append(source);
    puzzlePage.append(filters,count,start,info);refresh();
    if(autoStart&&queue.length)start.click();
  }
  function practice(mode:string,label:string,options:{
    reviewLine?:Position[]|undefined; replay?:Attempt|undefined;
    calendar?:{day:number;now:number;days:Progress};
    bank?:Puzzle[]; lessonStart?:number; topic?:string;
  }={}){
    const {reviewLine,replay,calendar,lessonStart,topic}=options;
    let bank=options.bank;
    let describeFeedback:(()=>string)|undefined;
    if(bank)puzzleHeading(label);else open(label);
    const free=mode==='board',coordinates=mode==='coordinates',daily=mode==='daily';
    const tactics=mode==='tactics'||mode==='retry'||replay?.kind==='combo';
    const single=daily||replay?.kind==='mate';
    const guided=mode==='lessons';
    const lessonChoice=el('select');
    const lessonText=el('p');
    const finished=completedLessons();
    const missed=new Set(read('missed').split(',').filter(Boolean));
    const rounds=combinations.filter(([fen],i)=>replay?i===replay.seed:mode!=='retry'||missed.has(fen));
    let seed=0;
    const played=el('strong','','puzzle-count');
    let alternateMate:string|undefined;
    function showCount(count:number){
      played.textContent=t('ألغاز لعبتها','Puzzles played')+' · '+count;
    }
    function markPuzzle(result:'correct'|'wrong'|'help'|'continue'){
      const id=bank![round]![0];
      const {solved:solvedIds,missed:missedIds,played:seen}=bankProgress();
      if(result==='continue'&&seen.has(id))return;
      if(result!=='help')seen.add(id);
      showCount(seen.size);
      if(result==='correct'){solvedIds.add(id);missedIds.delete(id);}
      else if(result==='wrong'||result==='help'){assisted=true;missedIds.add(id);solvedIds.delete(id);}
      const progress=bankRecord({solved:solvedIds,missed:missedIds,played:seen});
      const ok=save('bankProgress',progress);
      temporaryBank=ok?undefined:progress;
      warning.hidden=ok;warning.textContent=ok?'':storageWarning();
    }
    const recordAttempt=(success:boolean)=>{
      const attempt:Attempt={at:Date.now(),kind:tactics?'combo':'mate',
        seed:tactics?combinations.indexOf(rounds[round]!):seed,
        result:success?(assisted?'assisted':'solved'):'missed'};
      const rows=[attempt,...attemptsLog().slice(0,49)];
      temporaryAttempts=save('attempts',JSON.stringify(rows))?undefined:rows;
      warning.textContent=temporaryAttempts?storageWarning():'';
      warning.hidden=!temporaryAttempts;
      if(!success)assisted=true;
    };
    let round=0, assisted=false;
    if(guided)round=lessonStart??Math.max(0,lessons.findIndex(l=>!finished.has(lessonId(l))));
    const advance=button(t('اللغز التالي','Next puzzle'),()=>{
      round++;ended=false;assisted=false;feedback.textContent='';next();
    });
    const layout=el('div','','practice-layout'),board=el('div','','practice-board'),side=el('div','','practice-side');
    const note=el('strong'),summary=el('div'),feedback=el('div'),controls=el('div','','practice-controls');
    note.setAttribute('role','status');feedback.setAttribute('aria-live','polite');
    board.dir='ltr';side.append(note,summary,feedback,controls);layout.append(board,side);(bank?puzzlePage!:dialog!).append(layout);
    if(bank){
      side.prepend(played);showCount(bankProgress().played.size);
      feedback.className='puzzle-feedback';
    }
    const markTools=el('div');
    const marks=free?boardMarks(board,markTools,i18n):undefined;
    if(marks){side.append(markTools);disposeMarks=marks.dispose;}
    const warning=el('small');
    warning.hidden=true;warning.setAttribute('role','status');side.append(warning);
    let score=0,errors=0,ended=false,selected='',target='',flip=false;
    let prompt='',attempts=0;
    const vision=el('select'),orientation=el('select'),labels=el('input');
    labels.type='checkbox';labels.checked=true;
    const bestKey=()=>coordinates&&vision.value!=='squares'?mode+'.'+vision.value:mode;
    let line=reviewLine??[Position.initial()],index=0;
    let drill=!!reviewLine;
    if(reviewLine)flip=line[0]!.turn==='b';
    const hint=el('button',t('تلميح','Hint'));
    hint.type='button';
    const pos=()=>line[index]!;
    // Position identity distinguishes transpositions reached by different paths.
    // Keep siblings at the fork, swapping the active continuation when selected.
    const forks=new WeakMap<Position,Map<string,Position[]>>();
    const choices=el('div','','practice-controls');
    const forkLabel=t('التفريعات','Variations');
    choices.setAttribute('role','group');
    choices.setAttribute('aria-label',forkLabel);
    function rememberContinuation(){
      const parent=pos(),child=line[index+1];
      if(!child)return;
      const siblings=forks.get(parent)??new Map<string,Position[]>();
      siblings.set(child.fen(),line.slice(index+1));
      forks.set(parent,siblings);
    }
    function renderFork(){
      choices.replaceChildren();
      choices.hidden=true;
      const parent=pos(),siblings=forks.get(parent);
      if(drill||!siblings?.size)return;
      const current=line[index+1]?.fen();
      choices.append(el('small',t('التفريعات · الحفظ للخط الحالي فقط','Variations · Save stores the current line only')));
      for(const move of parent.legalMoves()){
        const key=parent.play(move).fen();
        if(key!==current&&!siblings.has(key))continue;
        const option=button(parent.toSan(move),()=>{
          const continuation=siblings.get(key);
          if(continuation){
            rememberContinuation();
            siblings.delete(key);
            line=line.slice(0,index+1).concat(continuation);
          }
          index++;selected='';feedback.textContent='';draw();
          board.querySelector<HTMLElement>('[data-square="'+parent.toUci(move).slice(2,4)+'"]')?.focus({preventScroll:true});
        });
        option.setAttribute('aria-pressed',String(key===current));
        choices.append(option);
      }
      choices.hidden=false;
    }
    const notation=(position:Position,uci:string)=>position.toSan(position.legalMoves().find(m=>position.toUci(m)===uci)!);
    const names=Array.from({length:64},(_,i)=>'abcdefgh'[i%8]!+String(8-Math.floor(i/8)));
    const duration=mode==='three'?180:mode==='five'?300:coordinates?30:0;
    let end=Date.now()+duration*1000;
    const promotion=el('select');
    promotion.setAttribute('aria-label',t('الترقية','Promotion'));
    const promotions=[['q','وزير','Queen'],['r','رخ','Rook'],['b','فيل','Bishop'],['n','حصان','Knight']] as const;
    for(const [v,ar,en] of promotions){
      const o=el('option',t(ar,en));o.value=v;promotion.append(o);
    }
    const scoreline=()=>{
      if(bank){
        const [id,,,rating]=bank[round]!;
        summary.textContent=ltr('#'+id)+' · '+t('التقييم ','Rating ')+rating;
        return;
      }
      if(free)return;
      if(replay&&single){summary.textContent=t('إعادة تدريب','Practice replay');return;}
      if(guided){
        summary.textContent=t('الدروس المكتملة ','Lessons completed ')+finished.size+t(' من ',' of ')+lessons.length;
        return;
      }
      if(tactics){
        summary.textContent=t('اللغز ','Puzzle ')+(round+1)+t(' من ',' of ')+rounds.length+
          t(' · بدون مساعدة ',' · Unassisted ')+score;
        return;
      }
      const time=Math.max(0,Math.ceil((end-Date.now())/1000));
      if(duration&&!time)ended=true;
      if(ended)clearInterval(timer);
      const best=Math.max(Number(read(bestKey()))||0,score);
      if(best>Number(read(bestKey())))save(bestKey(),String(best));
      summary.textContent=calendar?t('أيام متتالية ','Day streak ')+streak(calendar.days,calendar.now)
        :[t('النقاط ','Score ')+score, t('الأفضل ','Best ')+best,coordinates?'':t('الأخطاء ','Errors ')+errors+t(' من 3','/3'),duration?time+t(' ث',' s'):''].filter(Boolean).join(' · ');
      if(ended&&!daily)note.textContent=t('انتهت الجولة','Round complete');
      if(coordinates&&attempts)summary.textContent+=' · '+t('الدقة ','Accuracy ')+Math.round(score/attempts*100)+'%';
    };
    const fen=el('textarea');fen.dir='ltr';fen.setAttribute('aria-label','FEN / PGN');
    const play=(sq:string)=>{
      scoreline();if(ended)return;
      if(coordinates){
        attempts++;
        if(sq===target){score++;feedback.textContent='✓';}else{feedback.textContent='× '+target;}
        next();return;
      }
      const piece=parsePlacement(pos().fen()).get(sq);
      if(piece?.color===pos().turn){
        selected=selected===sq?'':sq;draw();return;
      }
      if(!selected)return;
      const options=pos().legalMoves().filter(m=>pos().toUci(m).startsWith(selected+sq));
      const move=options.find(m=>pos().toUci(m).length===4||pos().toUci(m).endsWith(promotion.value));
      if(!move){
        if(bank)feedback.dataset.result='wrong';
        describeFeedback=()=>(bank?'✗ ':'')+t('نقلة غير قانونية','Illegal move');
        feedback.textContent=describeFeedback();return;
      }
      const after=pos().play(move),state=after.status();
      selected='';
      if(bank){
        const puzzle=bank[round]!;
        const answer=puzzle[2];
        const mate=state.over&&state.reason==='checkmate';
        if(!mate&&pos().toUci(move)!==answer[index]){
          markPuzzle('wrong');
          feedback.dataset.result='wrong';
          describeFeedback=()=>t('✗ خطأ، حاول مرة أخرى','✗ Wrong move. Try again');
          feedback.textContent=describeFeedback();
        }else{
          feedback.dataset.result='right';
          if(mate&&pos().toUci(move)!==answer[index])alternateMate=pos().toUci(move);
          line.push(after);index++;
          if(mate||index===answer.length){
            ended=true;
            markPuzzle(assisted?'continue':'correct');
            const finalIndex=index;
            describeFeedback=()=>'✓ '+(mate?t('كش مات','Checkmate'):t('حل صحيح','Solved'))+
              (assisted?t(' بمساعدة',' with help'):'')+' · '+ltr(alternateMate
                ?solutionText([puzzle[0],puzzle[1],[...answer.slice(0,finalIndex-1),alternateMate],puzzle[3],puzzle[4]])
                :solutionText(puzzle));
            feedback.textContent=describeFeedback();
          }else{
            markPuzzle('continue');
            const reply=answer[index]!;
            line.push(after.play(reply));index++;
            describeFeedback=()=>t('✓ صحيح، تابع · رد الخصم ','✓ Correct, keep going · Reply ')+ltr(notation(after,reply));
            feedback.textContent=describeFeedback();
          }
        }
        draw();return;
      }
      if(guided){
        if(pos().toUci(move)!==lessons[round]![5]){
          feedback.textContent=t('النقلة قانونية. جرّب تحقيق هدف الدرس.','Legal move. Try the lesson objective.');
        }else{
          finished.add(lessonId(lessons[round]!));
          const progress=[...finished].join(',');
          temporaryLessons=save('lessons',progress)?undefined:progress;
          warning.hidden=temporaryLessons===undefined;
          warning.textContent=warning.hidden?'':storageWarning();
          feedback.textContent='✓ '+pos().toSan(move);
          line=[after];ended=true;
        }
        draw();scoreline();return;
      }
      if(tactics){
        const [fen,first,response]=rounds[round]!;
        if(!index && pos().toUci(move)===first){
          line.push(after,after.play(response));index=2;
          feedback.textContent=t('رد الخصم ','Reply ')+notation(after,response);
        }else if(state.over && state.reason==='checkmate'){
          recordAttempt(true);
          if(!assisted){score++;missed.delete(fen);}
          line.push(after);index++;ended=true;
          feedback.textContent='✓ '+line[index-1]!.toSan(move);
        }else{
          recordAttempt(false);
          assisted=true;missed.add(fen);
          feedback.textContent=t('جرّب نقلة أخرى. حُفظ اللغز للمراجعة.','Try again. Saved for practice.');
        }
        save('missed',[...missed].join(','));
        draw();scoreline();return;
      }
      if(free){
        if(drill){
          if(after.fen()!==line[index+1]?.fen()){
            feedback.textContent=t('نقلة قانونية، جرّب نقلة الخط المختار','Legal move. Try the move from this line.');
            draw();return;
          }
          index=Math.min(index+2,line.length-1);
          drill=index<line.length-1;
          feedback.textContent=drill?'✓':t('أحسنت، أتممت الخط','Line completed');
          draw();return;
        }
        if(line[index+1]?.fen()!==after.fen()){
          rememberContinuation();
          const siblings=forks.get(pos());
          line=line.slice(0,index+1).concat(siblings?.get(after.fen())??[after]);
          siblings?.delete(after.fen());
        }
        index++;feedback.textContent=state.over?({
          checkmate:t('كش مات','Checkmate'),stalemate:t('تعادل بالخنق','Stalemate'),
          insufficient_material:t('تعادل لعدم كفاية القطع','Insufficient material'),
          fifty_move:t('تعادل بقاعدة الخمسين نقلة','Fifty-move draw'),
          threefold:t('تعادل بتكرار الوضعية','Threefold repetition'),
          variant_win:t('فوز','Win'),variant_draw:t('تعادل','Draw'),
          dead_position:t('تعادل لاستحالة المات','Dead position'),
        })[state.reason]:after.isCheck()?t('كش','Check'):'';
        draw();return;
      }
      if(state.over&&state.reason==='checkmate'){
        recordAttempt(true);
        score++;feedback.textContent='✓ '+pos().toSan(move);
        if(single){
          const uci=pos().toUci(move);
          line=[after];ended=true;draw();note.textContent=t('كش مات','Checkmate');scoreline();
          if(calendar)void completeDay(uci);
        }else next();
      }else{
        recordAttempt(false);
        errors++;feedback.textContent=t('ليس ماتًا. حاول مرة أخرى','Not mate. Try again.');
        if(!daily&&errors>=3)ended=true;
        draw();scoreline();
      }
    };
    function draw(){
      const focused=board.contains(doc.activeElement)?doc.activeElement?.getAttribute('data-square'):null;
      const pieces=parsePlacement(pos().fen());
      board.replaceChildren();
      const targets=selected?pos().legalMoves().map(m=>pos().toUci(m)).filter(s=>s.startsWith(selected)).map(s=>s.slice(2,4)):[];
      const lastMove=alternateMate&&index===line.length-1?alternateMate:bank&&index>0?bank[round]![2][index-1]:undefined;
      const squares=flip?[...names].reverse():names;
      for(const [i,sq] of squares.entries()){
        const piece=coordinates?null:pieces.get(sq);
        const b=button('',()=>play(sq),'practice-cell');
        b.dataset.square=sq;b.setAttribute('aria-label',sq+(piece?' '+piece.color+piece.role:''));
        if((i+Math.floor(i/8))%2)b.classList.add('dark');
        if(lastMove&&(lastMove.slice(0,2)===sq||lastMove.slice(2,4)===sq))b.classList.add('puzzle-last');
        if(selected===sq)b.classList.add('selected');
        if(targets.includes(sq))b.classList.add('target');
        if(piece)b.append(el('span','','cb-piece cb-p-'+piece.color+piece.role));
        if(!coordinates||labels.checked){
          if(i%8===0)b.append(el('small',sq[1]!,'rank'));
          if(i>=56)b.append(el('small',sq[0]!,'file'));
        }
        board.append(b);
      }
      marks?.render(flip,pos().fen());
      if(focused)board.querySelector<HTMLElement>('[data-square="'+focused+'"]')?.focus({preventScroll:true});
      const color=pos().turn==='w'?t('الأبيض','White'):t('الأسود','Black');
      note.textContent=coordinates?t('حدّد المربع ','Find ')+prompt:color+(free?'':t(' · مات في نقلة',' · Mate in one'));
      if(bank){
        note.textContent=ended?t('انتهى اللغز','Puzzle complete'):color+t(' · جد أقوى نقلة',' · Find the best move');
        advance.hidden=!ended||round+1>=bank.length;
        hint.hidden=ended;
        reveal.hidden=ended;
        explanation.hidden=solutionNav.hidden=!ended;
        explanation.textContent=ended?puzzleNote(bank[round]![4],i18n.locale==='ar',topic):'';
        backPly.disabled=index===0;
        forwardPly.disabled=index>=line.length-1;
        promotion.hidden=ended||!pos().legalMoves().some(m=>pos().toUci(m).length===5);
      }
      if(guided){
        note.textContent=ended?t('أتممت الدرس','Lesson complete'):color;
        lessonChoice.selectedIndex=round;
        const lesson=lessons[round]!;
        lessonText.textContent=t(lesson[3],lesson[2]);
        hint.hidden=ended;
        advance.hidden=!ended||round+1===lessons.length;
      }
      if(tactics){
        note.textContent=ended?t('كش مات','Checkmate'):color+(index?t(' · مات في نقلة',' · Mate in one'):t(' · ابدأ بكش يجبر الخصم على رد واحد',' · Find a check with one forced reply'));
        advance.hidden=!ended||round+1>=rounds.length;
        hint.hidden=ended;
      }
      if(free){
        renderFork();
        hint.hidden=!drill;
        if(drill)note.textContent=t('تدريب · ','Practice · ')+color;
        fen.value=pos().fen();
        summary.textContent=i18n.locale==='ar'?'النقلة '+index+' من '+(line.length-1):'Ply '+index+' of '+(line.length-1);
      }
    }
    function next(){
      selected='';
      if(coordinates){
        flip=orientation.value==='black'||(orientation.value==='random'&&Math.random()<0.5);
        const options=names.filter(square=>square!==target);
        target=options[Math.floor(Math.random()*options.length)]!;
        const useMove=vision.value==='moves'||(vision.value==='mixed'&&attempts%2===0);
        prompt=useMove?'KQRBN'[Math.floor(Math.random()*5)]!+target:target;
      }
      else if(bank){
        alternateMate=undefined;describeFeedback=undefined;
        delete feedback.dataset.result;
        index=0;line=[Position.fromFen(bank[round]![1])];flip=pos().turn==='b';promotion.value='q';
      }
      else if(guided){
        const [,,,,fen]=lessons[round]!;
        line=[fen==='start'?Position.initial():Position.fromFen(fen)];
        flip=pos().turn==='b';
      }
      else if(tactics){
        index=0;line=[Position.fromFen(rounds[round]![0])];flip=pos().turn==='b';
      }
      else if(!free){
        assisted=false;
        seed=replay?.seed??(calendar?dailySeed(calendar.day):Math.floor(Math.random()*65536));
        line=[edgeMate(seed)];
        flip=pos().turn==='b';
      }
      draw();scoreline();
    }
    function resetVision(){
      clearInterval(timer);
      score=errors=attempts=0;ended=false;feedback.textContent='';
      end=Date.now()+duration*1000;
      next();timer=setInterval(scoreline,250);
    }
    const explanation=el('p','','bank-note');
    const solutionNav=el('div','','practice-controls');
    const backPly=button(t('النقلة السابقة','Previous move'),()=>{if(index>0){index--;draw();}});
    const forwardPly=button(t('النقلة التالية','Next move'),()=>{if(index<line.length-1){index++;draw();}});
    solutionNav.append(backPly,forwardPly);
    const reveal=button(t('عرض الحل','Show solution'),()=>{
      if(!bank||ended)return;
      delete feedback.dataset.result;
      markPuzzle('help');ended=true;selected='';
      line=[Position.fromFen(bank[round]![1])];index=0;
      for(const uci of bank[round]![2])line.push(line.at(-1)!.play(uci));
      const solution=solutionText(bank[round]!);
      describeFeedback=()=>ltr(solution);
      feedback.textContent=describeFeedback();draw();
    });
    const filtersButton=button(t('تغيير الفلاتر','Change filters'),()=>void library());
    if(bank){
      hint.onclick=()=>{
        if(ended||!bank)return;
        delete feedback.dataset.result;
        markPuzzle('help');
        const uci=bank[round]![2][index]!;
        describeFeedback=undefined;
        selected=uci.slice(0,2);feedback.textContent=notation(pos(),uci);draw();
      };
      controls.append(hint,reveal,advance,filtersButton);
      side.append(promotion,solutionNav,explanation);
    }else if(coordinates){
      vision.setAttribute('aria-label',t('نوع التدريب','Training mode'));
      orientation.setAttribute('aria-label',t('اتجاه الرقعة','Board orientation'));
      for(const [value,ar,en] of [['squares','مربعات','Squares'],['moves','نقلات','Moves'],['mixed','مختلط','Mixed']] as const){
        const item=el('option',t(ar,en));item.value=value;vision.append(item);
      }
      for(const [value,ar,en] of [['white','الأبيض','White'],['black','الأسود','Black'],['random','عشوائي','Random']] as const){
        const item=el('option',t(ar,en));item.value=value;orientation.append(item);
      }
      const toggle=el('label');
      toggle.append(labels,t(' إظهار الإحداثيات',' Show coordinates'));
      vision.onchange=resetVision;
      orientation.onchange=resetVision;
      labels.onchange=()=>{draw();scoreline();};
      controls.append(vision,orientation,toggle);
    }else controls.append(button(t('قلب الرقعة','Flip'),()=>{flip=!flip;draw();}));
    if(free){
      const step=(n:number)=>{drill=false;index=Math.max(0,Math.min(line.length-1,n));selected='';feedback.textContent='';draw();};
      controls.append(button(t('السابق','Back'),()=>step(index-1)),button(t('التالي','Next'),()=>step(index+1)));
      side.append(el('small',t('ترقية البيدق','Pawn promotion')),promotion,el('small',t('أدخل FEN أو خط PGN الرئيسي','Enter FEN or main-line PGN')),fen,
        button(t('تحميل الوضعية أو المباراة','Load position or game'),()=>{
          try{
            const input=fen.value.trim();
            const parsed=input.split(/\s/)[0]?.includes('/')?[Position.fromFen(input)]:parseLine(input);
            openings.selectedIndex=0;line=parsed;step(line.length-1);
          }catch{feedback.textContent=t('راجع الوضعية أو النقلات','Check the position or moves');}
        }));
      const openings=el('select');openings.setAttribute('aria-label',t('الافتتاحات','Openings'));
      for(const [title,moves] of [[t('اختر افتتاحًا','Choose an opening'),''],[t('الإيطالي','Italian'),'e4 e5 Nf3 Nc6 Bc4'],[t('الصقلي','Sicilian'),'e4 c5 Nf3 d6 d4 cxd4 Nxd4'],[t('جامبيت الوزير','Queen’s Gambit'),'d4 d5 c4'],[t('الإسباني','Ruy Lopez'),'e4 e5 Nf3 Nc6 Bb5'],[t('الفرنسي','French'),'e4 e6 d4 d5'],[t('كارو كان','Caro-Kann'),'e4 c6 d4 d5']] as const){
        const o=el('option',title);o.value=moves;openings.append(o);
      }
      openings.onchange=()=>{line=parseLine(openings.value);step(line.length-1);};
      const rehearse=(color:'w'|'b')=>{
        const first=line[0]!.turn===color?0:1;
        if(first>=line.length-1){
          feedback.textContent=t('اختر افتتاحًا أو حمّل نقلات لهذا اللون','Choose an opening or load moves for this side.');
          return;
        }
        drill=true;index=first;flip=color==='b';selected='';feedback.textContent='';draw();
      };
      hint.onclick=()=>{
        const move=pos().legalMoves().find(m=>pos().play(m).fen()===line[index+1]?.fen());
        if(move){selected=pos().toUci(move).slice(0,2);feedback.textContent=pos().toSan(move);draw();}
      };
      controls.append(hint);
      const drills=el('div','','practice-controls');
      drills.append(button(t('تدرّب بالأبيض','Practice as White'),()=>rehearse('w')),
                    button(t('تدرّب بالأسود','Practice as Black'),()=>rehearse('b')));
      side.append(openings,choices,drills);
      const library=el('details');
      const title=el('input'),entries=el('div');
      title.maxLength=60;title.placeholder=t('اسم الخط','Line name');
      title.setAttribute('aria-label',title.placeholder);
      type Entry={name:string;positions:string[];cursor:number};
      let saved:Entry[]=[];
      try{
        const raw:unknown=JSON.parse(read('library')||'[]');
        if(Array.isArray(raw))saved=raw.filter(e=>e&&typeof e.name==='string'&&Array.isArray(e.positions)
          &&e.positions.length>0&&e.positions.length<=1501&&Number.isInteger(e.cursor));
      }catch{/* Malformed browser data must not prevent board use. */}
      const account=player!==null;
      const opened=generation;
      let write:((items:Entry[])=>Promise<void>)|undefined;
      let busy=false;
      async function persist(next:Entry[]){
        if(account){
          if(!write||busy)return false;
          busy=true;
          try{
            await write(next);
            if(opened!==generation)return false;
            saved=next;renderEntries();return true;
          }catch{feedback.textContent=syncError();return false;}
          finally{busy=false;}
        }
        const encoded=JSON.stringify(next);
        save('library',encoded);
        if(read('library')!==encoded){feedback.textContent=t('تعذّر الحفظ على الجهاز','Device storage unavailable');return false;}
        saved=next;renderEntries();return true;
      }
      function renderEntries(){
        entries.replaceChildren();
        for(const item of saved){
          const row=el('div','','practice-top');
          const load=button(item.name,()=>{
            try{
              line=item.positions.map(f=>Position.fromFen(f));openings.selectedIndex=0;
              step(item.cursor);
            }catch{feedback.textContent=t('تعذّر فتح الخط','Cannot open line');}
          });
          const remove=button(t('حذف','Delete'),()=>{
            if(doc.defaultView?.confirm(t('حذف الخط المحفوظ؟','Delete saved line?')))persist(saved.filter(e=>e!==item));
          });
          row.append(load,remove);entries.append(row);
        }
      }
      const storeLine=button(t('حفظ الخط','Save line'),async()=>{
        const name=title.value.trim();
        if(!name){title.focus();return;}
        if(saved.some(e=>e.name===name)){feedback.textContent=t('اختر اسمًا مختلفًا','Choose a different name');return;}
        if(await persist([{name,positions:line.map(p=>p.fen()),cursor:index},...saved])){
          title.value='';feedback.textContent=account?t('تم الحفظ في حسابك','Saved to account'):t('تم الحفظ على الجهاز','Saved on this device');
        }
      });
      library.append(el('summary',account?t('مكتبتي','My library'):t('مكتبتي على الجهاز','My library on this device')),title,storeLine,entries);
      if(account){
        storeLine.disabled=true;
        entries.textContent=t('جارٍ التحميل…','Loading…');
        void collection('library',saved,item=>item.name).then(data=>{
          if(opened!==generation)return;
          saved=data.items;
          write=async items=>{
            try{await data.write(items);}
            catch(error){
              if(opened===generation){saved=data.current();renderEntries();}
              throw error;
            }
          };
          storeLine.disabled=false;renderEntries();
          if(data.importFailed)feedback.textContent=syncError();
          try{
            const guest:unknown=JSON.parse(localStorage.getItem('morphy.practice.guest.library')||'[]');
            if(Array.isArray(guest)&&guest.length){
              const importGuest=button(t('استيراد خطوط الضيف','Import guest lines'),async()=>{
                if(!doc.defaultView?.confirm(t('قد تحتوي الخطوط على بيانات شخص آخر يستخدم هذا الجهاز. استيرادها لحسابك؟',
                    'Guest lines may belong to someone else on this device. Import them into your account?')))return;
                const extra=guest.filter(e=>e&&typeof e.name==='string'&&!saved.some(item=>item.name===e.name));
                if(!extra.length||await persist([...extra,...saved]))importGuest.remove();
              });
              library.append(importGuest);
            }
          }catch{/* No readable guest library. */}
        }).catch(()=>{entries.textContent=syncError();});
      }else renderEntries();
      side.append(library);
    }else if(guided){
      lessonChoice.setAttribute('aria-label',t('اختر درسًا','Choose lesson'));
      lessons.forEach(([en,ar],i)=>lessonChoice.append(el('option',(i+1)+' · '+t(ar,en))));
      lessonChoice.onchange=()=>{round=lessonChoice.selectedIndex;ended=false;feedback.textContent='';next();};
      side.prepend(lessonChoice,lessonText);
      advance.textContent=t('الدرس التالي','Next lesson');
      hint.onclick=()=>{selected=lessons[round]![5].slice(0,2);feedback.textContent=notation(pos(),lessons[round]![5]);draw();};
      controls.append(hint,advance);
    }else if(tactics){
      hint.onclick=()=>{
        const puzzle=rounds[round]!;
        const uci=index?puzzle[3]:puzzle[1];
        assisted=true;missed.add(puzzle[0]);save('missed',[...missed].join(','));
        describeFeedback=undefined;
        selected=uci.slice(0,2);feedback.textContent=notation(pos(),uci);draw();
      };
      controls.append(hint,advance);
    }else if(single){
      controls.append(button(t('تلميح','Hint'),()=>{
        if(ended)return;
        const m=pos().legalMoves().find(m=>{const state=pos().play(m).status();return state.over&&state.reason==='checkmate';});
        if(m){assisted=true;selected=pos().toUci(m).slice(0,2);draw();}
      }));
    }
    const dateLabel=el('strong');
    const dates=el('div');
    function showDates(){
      if(!calendar)return;
      const {day,now,days}=calendar;
      dateLabel.textContent=new Date(day*86400000).toLocaleDateString(dateLocale(i18n.locale),
        {dateStyle:'long',timeZone:'UTC',calendar:'gregory'})+(day===now?'':t(' · تدريب',' · Practice'));
      dates.replaceChildren(dailyCalendar(doc,t,i18n.locale,days,now,day,d=>void openDaily(d)));
    }
    async function completeDay(move:string){
      if(!calendar)return;
      const token=generation,owner=player?.userId;
      const {day,days}=calendar;
      if(owner){
        dates.inert=true;feedback.textContent=t('جارٍ الحفظ…','Saving…');
        try{
          const result=await api.users.daily({day,move});
          if(token!==generation||player?.userId!==owner)return;
          calendar.now=result.today;
          days.clear();
          for(const entry of result.days)days.set(entry.day,entry.onTime);
          verifiedDay=days.get(result.today)?result.today:undefined;
        }catch{
          if(token!==generation||player?.userId!==owner)return;
          feedback.textContent=syncError();
          feedback.append(button(t('حاول مجددًا','Try again'),()=>void completeDay(move)));
          return;
        }finally{dates.inert=false;}
      }else{
        calendar.now=today();
        for(const [d,credit] of localDays())days.set(d,credit);
        if(!days.has(day))days.set(day,day===calendar.now);
        unsavedDays=save('calendar',JSON.stringify([...days]))?undefined:days;
        if(unsavedDays){
          warning.hidden=false;warning.textContent=storageWarning();
        }
      }
      if(!owner&&day===calendar.now){
        save('streak',String(streak(days,calendar.now)));save('day',String(day));
      }
      if(day===calendar.now&&doc.defaultView)didExercise(doc.defaultView,'daily','solved');
      feedback.textContent='✓';
      note.textContent=day===calendar.now?t('أحسنت، حللت لغز اليوم','Daily puzzle solved'):t('أحسنت، حللت لغزًا سابقًا','Past puzzle solved');
      showDates();scoreline();
    }
    if(calendar){
      side.prepend(dateLabel);side.append(dates);showDates();
      if(!player&&unsavedDays){warning.hidden=false;warning.textContent=storageWarning();}
    }
    if(replay)controls.append(button(historyLabel(),puzzleHistory));
    const restart=button(t('ابدأ من جديد','Restart'),()=>{
      if(bank||guided){index=0;ended=false;assisted=false;feedback.textContent='';next();return;}
      if(coordinates){resetVision();return;}
      dialog!.close();
      if(mode==='retry'&&!missed.size){render();return;}
      if(calendar){void openDaily(calendar.day);return;}
      practice(mode,label,{reviewLine,replay});
    });
    controls.append(restart);
    if(bank)refreshPage=changed=>{
      if(!bank)return;
      if(changed){
        // Keep only the public position. Discard the previous account's private queue.
        bank=[bank[round]!];round=0;
        warning.hidden=true;warning.textContent='';
      }
      puzzleHeading(t('مكتبة الألغاز','Puzzle library'));
      puzzlePage!.append(layout);
      showCount(bankProgress().played.size);
      hint.textContent=t('تلميح','Hint');
      reveal.textContent=t('عرض الحل','Show solution');
      filtersButton.textContent=t('تغيير الفلاتر','Change filters');
      restart.textContent=t('ابدأ من جديد','Restart');
      advance.textContent=t('اللغز التالي','Next puzzle');
      backPly.textContent=t('النقلة السابقة','Previous move');
      forwardPly.textContent=t('النقلة التالية','Next move');
      promotion.setAttribute('aria-label',t('الترقية','Promotion'));
      promotions.forEach(([,ar,en],i)=>{promotion.options[i]!.textContent=t(ar,en);});
      if(describeFeedback)feedback.textContent=describeFeedback();
      if(!warning.hidden)warning.textContent=storageWarning();
      draw();scoreline();
    };
    next();
    if(duration)timer=setInterval(scoreline,250);
  }
  // Mirror the actual starting position, including the player's orientation.
  const preview=(position:Position)=>miniBoard(doc,position.fen());
  const dailyCaption=(day:number)=>(player?verifiedDay:Number(read('day')))===day?'✓':t('مات في نقلة','Mate in one');
  function render(){
    hub!.replaceChildren(el('h2',t('التدريب','Practice')));
    const featured=el('div','','home-featured');
    const day=today();
    previewDay=day;
    const grid=el('div','','practice-menu');
    for(const [path,label,detail] of [
      ['/puzzles',t('ألغاز على مستواك','Puzzles at your level'),t('بتقييم خاص بك','With your own rating')],
      ['/puzzles/streak',t('سلسلة الألغاز','Puzzle streak'),t('حتى أول خطأ','Until the first mistake')],
      ['/solo',t('شطرنج فردي','Solo chess'),t('اترك قطعة واحدة','Leave one piece')],
      ['/guess-the-rating',t('خمّن التقييم','Guess the rating'),t('5 مباريات','5 games')],
    ] as const){
      const link=el('a',label,'button');
      link.href=path;
      // A server without puzzles takes its links off the page.
      link.dataset.route=path.startsWith('/puzzles')?'puzzles':path==='/solo'?'solo':'rating-guess';
      link.append(el('small',detail));
      grid.append(link);
    }
    const complete=completedLessons();
    const lesson=lessons.find(l=>!complete.has(lessonId(l)))??lessons[0]!;
    const [,,,,startPosition]=lesson;
    const lessonPosition=startPosition==='start'?Position.initial():Position.fromFen(startPosition);
    for(const [mode,label,detail] of [
      ['daily',t('لغز اليوم','Daily puzzle'),dailyCaption(day)],
      ['lessons',t('دروس تفاعلية','Guided lessons'),t('من الافتتاح إلى المات','First moves to mate')],
      ['tactics',t('مات في نقلتين','Mate in two'),t('6 ألغاز','6 puzzles')],
      ['bank',t('مكتبة الألغاز','Puzzle library'),''],
      ['three',t('تحدّي السرعة','Sprint'),t('3 دقائق','3 minutes')],
      ['five',t('تحدّي التركيز','Focus'),t('5 دقائق','5 minutes')],
      ['survival',t('تدريب مفتوح','Survival'),t('3 أخطاء','3 mistakes')],
      ['coordinates',t('إحداثيات الرقعة','Coordinates'),t('30 ثانية','30 seconds')],
      ['board',t('رقعة حرّة','Free board'),'FEN · PGN'],
    ] as const){
      const b=button(label,()=>mode==='bank'?launchLibrary():mode==='daily'?void openDaily():practice(mode,label));b.dataset.practice=mode;
      if(mode==='daily'||mode==='lessons'||mode==='tactics'){
        const pos=mode==='daily'?edgeMate(dailySeed(day)):
          mode==='lessons'?lessonPosition:Position.fromFen(combinations[0]![0]);
        const header=el('span','','home-caption');
        header.append(el('strong',label),el('small',mode==='lessons'?lesson[i18n.locale==='ar'?1:0]:detail));
        const footer=el('span','','home-play');
        const side=pos.turn==='w'?t('الأبيض يلعب','White to move'):t('الأسود يلعب','Black to move');
        footer.append(el('span',mode==='lessons'?t('ابدأ الدرس','Open lesson'):side),el('span',i18n.locale==='ar'?'←':'→'));
        b.className='home-exercise';
        b.replaceChildren(header,preview(pos),footer);
        featured.append(b);
      }else{
        if(detail)b.append(el('small',detail));
        grid.append(b);
      }
    }
    if(combinations.some(([fen])=>read('missed').split(',').includes(fen))){
      const label=t('راجع أخطاءك','Practice mistakes');
      const retry=button(label,()=>practice('retry',label));retry.dataset.practice='retry';grid.append(retry);
    }
    grid.append(button(historyLabel(),puzzleHistory));
    if(player){
      const title=t('سباق الألغاز','Puzzle race');
      const race=button(title,()=>{
        if(!player)return;
        open(title);
        disposeRace=mountPuzzleRace(dialog!,api,t,read('race'),code=>save('race',code),fen=>{
          const pos=Position.fromFen(fen);
          const mate=pos.legalMoves().find(m=>{
            const s=pos.play(m).status();
            return s.over&&s.reason==='checkmate';
          });
          if(mate)practice('board',t('كش مات في نقلة','Mate in one'),{reviewLine:[pos,pos.play(mate)]});
        });
      });
      race.dataset.practice='race';grid.append(race);
    }
    if(player)grid.append(button(t('الأرشيف والمفضلة','Archive & favorites'),()=>void history()));
    const rail=el('div','','home-tools');
    rail.append(el('h3',t('تمارين وأدوات','Training tools')),grid);
    const layout=el('div','','home-studio');
    layout.append(featured,rail);
    hub!.append(...(doc.defaultView?[trainingLink(doc,doc.defaultView,i18n.locale==='ar')]:[]),layout);
    if(catalog){
      catalog.replaceChildren(button(t('مكتبة الألغاز','Puzzle library'),launchLibrary),
        button(t('دروس تفاعلية','Guided lessons')+' · '+lessons.length,()=>practice('lessons',t('دروس تفاعلية','Guided lessons'))));
      for(const [start,end,title] of [
        [0,8,t('أساسيات الشطرنج','Essentials')],[8,28,t('خطط الافتتاح','Opening plans')],
        [28,34,t('التكتيك والدفاع','Tactics and defense')],[34,40,t('التبييت والنهايات','Castling and endgames')]
      ] as const){
        const section=lessons.slice(start,end);
        const unfinished=section.findIndex(l=>!complete.has(lessonId(l)));
        const done=section.filter(l=>complete.has(lessonId(l))).length;
        const item=button(title,()=>practice('lessons',t('دروس تفاعلية','Guided lessons'),{lessonStart:start+Math.max(0,unfinished)}));
        item.append(el('small',done+' / '+section.length));catalog.append(item);
      }
    }
  }
  dialog.onclose=()=>{if(!dialog.open){clear();render();}};
  // A tab can stay open through midnight. Refresh only the puzzle so another
  // practice button keeps its focus and a running exercise stays untouched.
  let previewDay=today();
  const refreshDaily=()=>{
    const day=today();
    const daily=hub.querySelector('[data-practice="daily"]');
    if(!daily)return;
    const caption=daily.querySelector('small');
    const label=dailyCaption(day);
    if(caption&&caption.textContent!==label)caption.textContent=label;
    if(day===previewDay)return;
    previewDay=day;
    const position=edgeMate(dailySeed(day));
    daily.querySelector('.home-position')?.replaceWith(preview(position));
    const turn=daily.querySelector('.home-play span');
    if(turn)turn.textContent=position.turn==='w'?t('الأبيض يلعب','White to move'):t('الأسود يلعب','Black to move');
  };
  const refreshTimer=doc.defaultView?.setInterval(refreshDaily,60000);
  doc.addEventListener('visibilitychange',refreshDaily);
  const off=i18n.onLocaleChange(()=>{render();if(activePage)refreshPage?.(false);});
  render();
  return {
    puzzles(){activePage=true;void library(true);},
    daily:{
      open(){void openDaily();},
      async solved():Promise<boolean>{
        if(!player)return Number(read('day'))===today();
        const data=await api.users.daily();
        return data.days.some(entry=>entry.day===data.today);
      },
    },
    session(p:Player){
      if(player?.userId!==p?.userId){
        verifiedDay=undefined;
        temporaryAttempts=undefined;
        temporaryBank=undefined;
        temporaryLessons=undefined;
        if(dialog.open)dialog.close();
      }
      const changed=player?.userId!==p?.userId;
      player=p;render();
      if(changed&&activePage)refreshPage?.(true);
    },
    dispose(){
      doc.defaultView?.clearInterval(refreshTimer);
      doc.removeEventListener('visibilitychange',refreshDaily);
      if(activePage)doc.title=previousTitle;
      activePage=false;refreshPage=undefined;puzzlePage?.replaceChildren();
      off();catalog?.replaceChildren();dialog.onclose=null;dialog.close();clear();hub.replaceChildren();},
  };
}
