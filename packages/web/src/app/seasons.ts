import type {GambitClient} from '../api/client.js';
import type {I18n} from '../i18n/manager.js';

export function mountSeasons(doc:Document,api:GambitClient,i18n:I18n,id:string|null){
  const league=doc.getElementById('league-season');
  const controls=doc.getElementById(id?'daily-entry':'daily-host');
  const status=doc.getElementById(id?'entry-status':'host-status');
  let revision=0,request=0,ago=0;
  let player:string|null=null;
  let poll:ReturnType<typeof setTimeout>|undefined;
  let busy=false;
  const t=i18n.t.bind(i18n);
  function node<K extends keyof HTMLElementTagNameMap>(tag:K,text=''){
    const el=doc.createElement(tag);
    el.textContent=text;
    return el;
  }
  function button(label:string,key:string,click:()=>void){
    const el=node('button',label);
    el.type='button';
    el.className='button';
    el.id=key;
    el.onclick=click;
    return el;
  }

  async function season(){
    if(id||!league)return;
    const key=++request;
    const title=node('h3',t('league.title'));
    const back=button(t('league.previous'),'league-previous',()=>{ago++;void season();});
    const next=button(t('league.next'),'league-next',()=>{ago--;void season();});
    back.disabled=ago>=12;
    next.disabled=ago===0;
    const body=node('div',t('game.conditional.updating'));
    body.setAttribute('aria-live','polite');
    league.replaceChildren(title,node('p',t('league.rules')),back,next,
      button(t('league.refresh'),'league-refresh',()=>void season()),body);
    try{
      const result=await api.tournaments.league(ago);
      if(key!==request)return;
      const date=(ms:number)=>new Date(ms).toLocaleDateString(i18n.locale,{timeZone:'UTC',year:'numeric',month:'short',day:'numeric'});
      const range=node('p',date(result.start)+' – '+date(result.end-1));
      range.id='league-range';
      body.replaceChildren(range);
      if(!result.standings.length){body.append(node('p',t('league.empty')));return;}
      const table=node('table');
      table.id='league-table';
      const header=table.createTHead().insertRow();
      for(const text of ['#',t('league.player'),t('league.games'),t('league.wins'),t('league.draws'),t('league.points')]){
        const th=node('th',text);
        th.scope='col';
        header.append(th);
      }
      const rows=table.createTBody();
      for(const row of result.standings){
        const tr=rows.insertRow();
        for(const v of [row.rank,row.handle,row.games,row.wins,row.draws,row.points])tr.insertCell().textContent=String(v);
      }
      body.append(table);
    }catch{if(key===request)body.textContent=t('league.error');}
  }

  async function session(user:string|null){
    clearTimeout(poll);
    player=user;
    const key=++revision;
    if(!controls||!status)return;
    controls.replaceChildren();
    status.textContent='';
    if(!user)return;
    async function submit(action:()=>Promise<{id:string}>){
      if(key!==revision||!controls||!status)return;
      if(busy)return;
      busy=true;
      const buttons=controls.querySelectorAll('button:not(:disabled)');
      buttons.forEach(b=>(b as HTMLButtonElement).disabled=true);
      status.textContent=t('game.conditional.updating');
      try{
        const updated=await action();
        if(key===revision)doc.defaultView?.location.assign('/tournaments/'+encodeURIComponent(updated.id));
      }catch{
        if(key===revision)status.textContent=t('league.error');
        buttons.forEach(b=>(b as HTMLButtonElement).disabled=false);
      }finally{busy=false;}
    }
    try{
      const me=await api.users.me();
      if(key!==revision||me.id!==user)return;
      const director=me.roles.includes('tournament_director');
      if(!id){
        if(!director)return;
        const details=node('details');
        details.append(node('summary',t('league.create')));
        const form=node('form');
        const name=node('input');
        name.id='daily-name';
        name.required=true;
        name.maxLength=70;
        name.dir='auto';
        const format=node('select');
        format.id='daily-format';
        for(const value of ['round_robin','swiss']){
          const option=node('option',t(value==='swiss'?'tournaments.format.swiss':'tournaments.format.roundRobin'));
          option.value=value;
          format.append(option);
        }
        const rounds=node('input');
        rounds.id='daily-rounds';
        rounds.type='number';
        rounds.min='1';rounds.max='20';rounds.value='3';rounds.required=true;
        const count=node('label',t('league.rounds'));
        count.append(rounds);
        format.onchange=()=>{count.hidden=rounds.disabled=format.value!=='swiss';};
        count.hidden=rounds.disabled=true;
        const label=node('label',t('league.name'));
        label.append(name);
        const kind=node('label',t('league.format'));
        kind.append(format);
        const create=node('button',t('league.create'));
        create.className='button';
        create.id='daily-create';
        form.append(label,kind,count,create);
        form.onsubmit=e=>{
          e.preventDefault();
          if(!name.value.trim()){name.focus();return;}
          void submit(()=>api.tournaments.createDaily(name.value.trim(),format.value==='swiss'?'swiss':'round_robin',Number(rounds.value)));
        };
        details.append(form);
        controls.append(details);
        return;
      }
      const detail=await api.tournaments.byId(id);
      if(key!==revision||detail.timeControl.kind!=='daily'||detail.format==='arena')return;
      // Refresh stale pairings and registration after another player acts.
      if(detail.state!=='finished'){
        const check=async()=>{
          if(key!==revision)return;
          try{
            if(!busy && !doc.hidden){
              const latest=await api.tournaments.byId(id);
              if(key!==revision||busy||latest.format==='arena')return;
              if(latest.state!==detail.state || latest.roundsGenerated!==detail.roundsGenerated ||
                latest.participants.join(',')!==detail.participants.join(',')){
                doc.defaultView?.location.reload();
                return;
              }
              if(latest.state==='running'){
                const rounds=await api.tournaments.rounds(id);
                const mine=rounds.at(-1)?.pairings.find(p=>p.kind==='game' && (p.white===user||p.black===user));
                const target=mine?.kind==='game' && mine.gameId?'/game/'+encodeURIComponent(mine.gameId):null;
                if(key===revision&&!busy&&target!==(doc.getElementById('daily-board')?.getAttribute('href')??null)){
                  doc.defaultView?.location.reload();
                  return;
                }
              }
            }
          }catch{ /* Keep the last visible pairing and try again. */ }
          finally{if(key===revision)poll=setTimeout(check,15000);}
        };
        poll=setTimeout(check,15000);
      }
      if(detail.state==='registration'){
        const joined=detail.participants.includes(user);
        controls.append(button(t(joined?'league.leave':'league.join'),'daily-join',()=>void submit(()=>
          joined?api.tournaments.leave(id,user):api.tournaments.enter(id))));
        if(director){
          const start=button(t('league.start'),'daily-start',()=>void submit(()=>api.tournaments.startDaily(id)));
          start.disabled=detail.participants.length<2;
          controls.append(start,button(t('league.refresh'),'daily-refresh',()=>doc.defaultView?.location.reload()));
        }
      }else if(detail.state==='running'){
        const rounds=await api.tournaments.rounds(id);
        if(key!==revision)return;
        for(const pair of rounds.at(-1)?.pairings??[]){
          if(pair.kind!=='game'||!pair.gameId||(pair.white!==user&&pair.black!==user))continue;
          const link=node('a',t('league.board'));
          link.id='daily-board';
          link.href='/game/'+encodeURIComponent(pair.gameId);
          link.className='button';
          controls.append(link);
        }
      }
    }catch{if(key===revision)status.textContent=t('league.error');}
  }
  if(!id)void season();
  const off=i18n.onLocaleChange(()=>{void session(player);if(!id)void season();});
  return {session,dispose(){clearTimeout(poll);revision++;request++;off();}};
}
