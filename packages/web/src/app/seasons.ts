import { dateLocale } from '../i18n/metadata.js';
import type {GambitClient} from '../api/client.js';
import type {TournamentDetail} from '../api/models.js';
import type {I18n} from '../i18n/manager.js';
import {HttpError} from '../net/errors.js';
import {openCreateTournament} from './page-actions.js';
import {refusal} from './page-form.js';

const DAILY_POLL_MS=15000;
/** A game on the clock starts without waiting for its players, so look for it often. */
const LIVE_POLL_MS=5000;

export function mountSeasons(doc:Document,api:GambitClient,i18n:I18n,id:string|null){
  const league=doc.getElementById('league-season');
  const controls=doc.getElementById(id?'daily-entry':'daily-host');
  const status=doc.getElementById(id?'entry-status':'host-status');
  let revision=0,request=0,ago=0,disposed=false;
  let player:string|null=null;
  let poll:ReturnType<typeof setTimeout>|undefined;
  let busy=false;
  const t=i18n.t.bind(i18n);
  const ar=()=>i18n.locale==='ar';
  function node<K extends keyof HTMLElementTagNameMap>(tag:K,text=''){
    const el=doc.createElement(tag);
    el.textContent=text;
    return el;
  }
  function button(label:string,key:string,click:()=>void,cls='button'){
    const el=node('button',label);
    el.type='button';
    el.className=cls;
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
      const date=(ms:number)=>new Date(ms).toLocaleDateString(dateLocale(i18n.locale),{timeZone:'UTC',year:'numeric',month:'short',day:'numeric'});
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

  /** The address of the board this player has to sit at now. */
  async function myBoard(detail:TournamentDetail,user:string){
    if(!id||detail.state!=='running')return null;
    const games=detail.format==='arena'?(await api.tournaments.live(id)).games
      :((await api.tournaments.rounds(id)).at(-1)?.pairings??[]).flatMap(pair=>pair.kind==='game'?[pair]:[]);
    const mine=games.find(game=>game.gameId&&(game.white===user||game.black===user));
    if(!mine)return null;
    if(detail.format!=='arena'){
      // A round keeps the links of its finished games, so ask the game itself. One that has just started may not be listed yet.
      const game=await api.games.byId(mine.gameId!).catch((error:unknown)=>{
        if(error instanceof HttpError&&error.status===404)return null;
        throw error;
      });
      if(game?.endedAt)return null;
    }
    // The game page leads back here when the game ends.
    return '/game/'+encodeURIComponent(mine.gameId!)+'?tournament='+encodeURIComponent(id);
  }
  const isIn=(detail:TournamentDetail,user:string)=>detail.participants.includes(user)&&!detail.withdrawn?.includes(user);

  async function session(user:string|null){
    if(disposed)return;
    clearTimeout(poll);
    player=user;
    const key=++revision;
    if(!controls||!status)return;
    status.textContent='';
    if(!user&&!id){controls.replaceChildren();return;}
    async function submit(action:()=>Promise<TournamentDetail>){
      if(key!==revision||!controls||!status||busy)return;
      busy=true;
      const buttons=controls.querySelectorAll('button:not(:disabled)');
      buttons.forEach(b=>(b as HTMLButtonElement).disabled=true);
      status.textContent=t('game.conditional.updating');
      try{
        const next=await action();
        const playing=user&&next.timeControl.kind!=='daily'&&isIn(next,user);
        const seat=playing?await myBoard(next,user).catch(()=>null):null;
        if(key!==revision)return;
        if(seat)doc.defaultView?.location.assign(seat);
        else doc.defaultView?.location.reload();
      }catch(error){
        if(key===revision)status.textContent=refusal(error,ar());
        buttons.forEach(b=>(b as HTMLButtonElement).disabled=false);
      }finally{busy=false;}
    }
    try{
      const [me,detail]=await Promise.all([user?api.users.me():null,id?api.tournaments.byId(id):null]);
      if(key!==revision||(me&&me.id!==user))return;
      const director=me?.roles.includes('tournament_director')??false;
      if(!id||!detail){
        controls.replaceChildren(...(director?[button(t('league.create'),'tournament-create',()=>openCreateTournament(doc,api,i18n),'button primary')]:[]));
        return;
      }
      const running=detail.state==='running',arena=detail.format==='arena',daily=detail.timeControl.kind==='daily';
      const open=detail.state==='registration'||(running&&arena);
      if(!user){
        controls.replaceChildren();
        if(open){
          const link=node('a',t('league.signIn'));
          link.href='#auth';
          controls.append(link);
        }
        return;
      }
      const left=detail.withdrawn?.includes(user)??false;
      const joined=isIn(detail,user);
      const board=joined?await myBoard(detail,user):null;
      if(key!==revision)return;
      controls.replaceChildren();
      if(board){
        const link=node('a',t('league.board'));
        link.id='daily-board';
        link.href=board;
        link.className='button primary';
        controls.append(link);
      }
      if(open&&!joined){
        const join=button(t(left?'league.back':'league.join'),'daily-join',()=>void submit(()=>api.tournaments.enter(id)),'button primary');
        controls.append(join);
      }
      if(joined&&detail.state!=='finished'){
        controls.append(button(t('league.leave'),'daily-leave',()=>{
          // Only an arena takes a player back once it runs.
          if(running&&!arena&&!doc.defaultView?.confirm(t('league.leaveSure')))return;
          void submit(()=>api.tournaments.leave(id,user));
        }));
      }
      if(director&&detail.state==='registration'){
        const start=button(t('league.start'),'daily-start',()=>void submit(()=>api.tournaments.start(id)),joined?'button primary':'button');
        start.disabled=detail.participants.length<2;
        controls.append(start,button(t('league.refresh'),'daily-refresh',()=>doc.defaultView?.location.reload()));
      }
      const note=joined&&!board&&detail.state!=='finished'?(daily?'league.inDaily':'league.inLive')
        :running&&!open&&!joined?(left?'league.leftNote':'league.closed'):null;
      if(note)controls.append(node('p',t(note)));
      if(detail.state==='finished')return;
      // Refresh stale pairings and registration after another player acts.
      const wait=daily?DAILY_POLL_MS:LIVE_POLL_MS;
      const check=async()=>{
        if(key!==revision)return;
        try{
          if(!busy&&(!daily||!doc.hidden)){
            const latest=await api.tournaments.byId(id);
            const now=joined?await myBoard(latest,user):null;
            if(key!==revision||busy)return;
            const stale=latest.state!==detail.state
              ||(latest.format!=='arena'&&detail.format!=='arena'&&latest.roundsGenerated!==detail.roundsGenerated)
              ||(!(running&&arena)&&latest.participants.join(',')!==detail.participants.join(','));
            // The clock of a live game is already running: take its player there.
            if(now&&now!==board&&!daily)doc.defaultView?.location.assign(now);
            else if(stale)doc.defaultView?.location.reload();
            // The game ended, or the player left or came back in another tab.
            else if(now!==board||isIn(latest,user)!==joined)void session(user);
          }
        }catch{ /* Keep the last visible pairing and try again. */ }
        finally{if(key===revision)poll=setTimeout(check,wait);}
      };
      poll=setTimeout(check,wait);
    }catch{if(key===revision)status.textContent=t('league.error');}
  }
  if(!id)void season();
  const off=i18n.onLocaleChange(()=>{void session(player);if(!id)void season();});
  return {session,dispose(){disposed=true;clearTimeout(poll);revision++;request++;off();}};
}
