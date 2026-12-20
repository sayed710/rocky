import { Game, isHumanGamePlayers, type GameEvent } from '@chess-platform/game';

export interface VacationBalance {
  readonly days:number;
  readonly nextAt:number;
  readonly until:number;
}

const DAY=86_400_000;
const WEEK=7*DAY;

// Anchor accrual to the first debit. Reads can project the balance without
// writing it or moving the next credit when the page is refreshed.
export function vacationBalance(previous:VacationBalance|undefined, at:number, activate=false):VacationBalance {
  let {days,nextAt,until}=previous??{days:7,nextAt:0,until:0};
  if(nextAt && at>=nextAt){
    const weeks=1+Math.floor((at-nextAt)/WEEK);
    days=Math.min(14,days+weeks);
    nextAt+=weeks*WEEK;
  }
  if(until<=at){
    until=0;
    if(activate && days>0){
      days--;
      nextAt ||= at+WEEK;
      until=at+DAY;
    }
  }
  return {days,nextAt,until};
}

export function openingVacations(events:readonly GameEvent[], windows:ReadonlyMap<string,number>):readonly GameEvent[]{
  const first=events[0];
  if(first?.type!=='GameCreated'||first.variant!=='standard'||first.timeControl.kind!=='daily'||
     !isHumanGamePlayers(first.players)||!windows.size)return events;
  const result=[...events];
  let game=Game.fromEvents(events);
  for(const by of ['w','b'] as const){
    const until=windows.get(by==='w'?first.players.white:first.players.black);
    if(!until||until<=first.at)continue;
    // Acceptance can already be in flight when the player lock is acquired.
    const pause=game.accountVacation(by,Math.max(first.at,until-DAY),until);
    result.push(...pause.events);
    game=pause.game;
  }
  return result;
}
