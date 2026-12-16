import {randomInt, randomUUID} from 'node:crypto';
import {Position} from '@chess-platform/core';
import {HttpError} from './http/errors';

type Seat={id:string; score:number; errors:number; missed?:number[]};
export type Race={code:string; start:number; seed:number; expires:number; host:Seat; guest?:Seat};
export interface RaceStore {
  create(race:Race,now:number):Promise<boolean>;
  get(code:string):Promise<Race|undefined>;
  update(code:string,apply:(current:Race)=>Race):Promise<Race>;
}

export const duration=90000;
const seat=(id:string):Seat=>({id,score:0,errors:0});
const missing=()=>HttpError.notFound('No available race');
export const finished=(race:Race,now:number)=>!!race.guest&&
  (now>=race.start+duration||(race.host.errors>=3&&race.guest.errors>=3));

export function memoryRaces():RaceStore {
  const rows=new Map<string,Race>();
  return {
    async create(race,now){
      for(const [code,row] of rows){
        if(row.expires<=now)rows.delete(code);
        else if(row.host.id===race.host.id){
          if(!finished(row,now))return false;
        }
      }
      rows.set(race.code,race);return true;
    },
    async get(code){return rows.get(code);},
    async update(code,apply){
      const row=rows.get(code);
      if(!row)throw missing();
      const next=apply(row);
      rows.set(code,next);return next;
    },
  };
}

// A deterministic permutation per race. Both seats see the same sequence,
// independently of how quickly the other player advances.
function puzzle(seed:number,index:number){
  const n=(seed+index*137)%480;
  const black=n%2===1;
  const rank=1+Math.floor(n/8)%6;
  const file=3+Math.floor(n/48)%5;
  const row=rank<4?7:0;
  const cells=Array<string>(64).fill('1');
  function put(x:number,y:number,piece:string){
    if(n&2)x=7-x;
    if(n&4)y=7-y;
    cells[8*y+x]=black?piece.toLowerCase():piece.toUpperCase();
  }
  put(2,rank,'K');
  put(file,row,n>=240&&Math.abs(rank-row)!==file?'Q':'R');
  cells[8*((n&4)?7-rank:rank)+((n&2)?7:0)]=black?'K':'k';
  const layout=Array.from({length:8},(_,r)=>cells.slice(r*8,r*8+8).join('').replace(/1+/g,s=>String(s.length))).join('/');
  return Position.fromFen(layout+(black?' b':' w')+' - - 0 1');
}

export async function createRace(store:RaceStore,id:string,now:number){
  const race:Race={code:randomUUID(),host:seat(id),start:0,expires:now+300000,seed:randomInt(480)};
  if(!await store.create(race,now))throw HttpError.conflict('Already hosting');
  return race;
}

export function joinRace(row:Race,id:string,now:number){
  if(row.expires<=now||row.host.id===id)throw missing();
  if(row.guest){
    if(row.guest.id===id)return row;
    throw missing();
  }
  return {...row,guest:seat(id),start:now+4000,expires:now+604000};
}

function seats(race:Race,id:string,now:number){
  if(now>=race.expires)throw missing();
  if(race.host.id===id)return {mine:race.host,other:race.guest};
  if(race.guest?.id===id)return {mine:race.guest,other:race.host};
  throw missing();
}

export function submitRace(row:Race,id:string,now:number,index:number,uci:string){
  const {mine}=seats(row,id,now);
  if(!row.guest||now<row.start||finished(row,now)||mine.errors>=3||index!==mine.score+mine.errors)
    throw HttpError.conflict('Race or puzzle changed');
  const pos=puzzle(row.seed,index);
  const move=pos.legalMoves().find(m=>pos.toUci(m)===uci);
  if(!move)throw HttpError.badRequest('Illegal move');
  const result=pos.play(move).status();
  const next=result.over&&result.reason==='checkmate'?{...mine,score:mine.score+1}:
    {...mine,errors:mine.errors+1,missed:[...(mine.missed??[]),index]};
  return row.host.id===id?{...row,host:next}:{...row,guest:next};
}

export function raceView(row:Race,id:string,now:number){
  const {mine,other}=seats(row,id,now);
  const phase=!other?'waiting':finished(row,now)?'finished':now<row.start?'countdown':'playing';
  const index=mine.score+mine.errors;
  return {code:row.code,phase,index,score:mine.score,errors:mine.errors,
    missed:phase==='finished'?(mine.missed??[]).map(i=>puzzle(row.seed,i).fen()):[],
    rivalScore:other?.score??0,rivalErrors:other?.errors??0,
    remainingMs:Math.max(0,(phase==='waiting'?row.expires:phase==='countdown'?row.start:
      phase==='finished'?now:row.start+duration)-now),
    fen:phase==='playing'&&mine.errors<3?puzzle(row.seed,index).fen():''};
}
