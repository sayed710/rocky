import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseTimeControl } from '../src/domain';
import { pgnTimeControl } from '../src/game-export/finished-game-pgn';
import { startHarness } from './helpers';
import { ConcurrencyError, vacationBalance } from '@chess-platform/persistence';

const daily = { kind: 'daily', initialMs: 86_400_000, incrementMs: 0, delayMs: 0 } as const;

test('daily is fixed per move and exports as one move per day', () => {
  assert.deepEqual(parseTimeControl(daily), daily);
  assert.equal(pgnTimeControl(daily), '1/86400');
  for (const key of ['initialMs', 'incrementMs', 'delayMs']) {
    assert.throws(() => parseTimeControl({ ...daily, [key]: 1 }));
  }
});

test('only the waiting player may store a legal conditional reply for the current ply', async()=>{
  const h=await startHarness();
  try {
    const white=await h.makeUser('line-white');
    const black=await h.makeUser('line-black');
    const viewer=await h.makeUser('line-viewer');
    const created=await h.json('POST','/v1/seeks',{token:white.token,
      body:{variant:'standard',color:'white',timeControl:daily,rated:false}});
    const accepted=await h.json('POST',`/v1/seeks/${created.body.id}/accept`,{token:black.token});
    const path=`/v1/games/${accepted.body.gameId}/conditional-reply`;
    const post=(token:string,body:Record<string,unknown>)=>h.json('POST',path,{token,body});
    const line={expected:'e2e4',reply:'e7e5'};
    const save={action:'save',ply:0,...line};
    assert.equal((await post(white.token,save)).status,409);
    assert.equal((await post(black.token,{...save,ply:2})).status,409);
    assert.equal((await post(black.token,{...save,reply:'e7e4'})).status,422);
    assert.deepEqual((await post(black.token,save)).body,line);
    assert.equal((await post(viewer.token,{action:'read',ply:0})).status,404);
    assert.equal((await post(white.token,{action:'read',ply:0})).status,409);
    assert.deepEqual((await post(black.token,{action:'read',ply:0})).body,line);
    for(const continuation of ['g1f3','g1f3 b8b4','a1a1 b8c6','x'.repeat(192)]){
      assert.equal((await post(black.token,{...save,continuation})).status,422);
    }
    const continuation='g1f3 b8c6 f1c4 g8f6';
    const tree=continuation+'|g1f3 b8c6 f1b5 a7a6|d2d4 e5d4';
    assert.deepEqual((await post(black.token,{...save,continuation:tree})).body,{...line,continuation:tree});
    for(const branch of ['g1f3 g8f6','g1f3 b8c6',continuation,'d2d4','']){
      assert.equal((await post(black.token,{...save,continuation:continuation+'|'+branch})).status,422);
    }
    assert.equal((await post(black.token,{action:'read',ply:0})).body.continuation,tree);
    assert.deepEqual((await post(black.token,{...save,continuation})).body,{...line,continuation});
    assert.deepEqual((await post(black.token,save)).body,line);
    const option={expected:'d2d4',reply:'d7d5'};
    const add={action:'add',ply:0,...option};
    assert.deepEqual((await post(black.token,add)).body,{...option,alternatives:[line]});
    assert.equal((await post(black.token,{...add,reply:'d7d1'})).status,422);
    assert.equal((await post(white.token,{...add,action:'remove'})).status,409);
    assert.deepEqual((await post(black.token,{...add,reply:'g8f6'})).body,
      {...option,reply:'g8f6',alternatives:[line]});
    assert.deepEqual((await post(black.token,{...add,action:'remove'})).body,line);
    await post(black.token,add);
    assert.deepEqual((await post(black.token,save)).body,line);
    assert.deepEqual((await post(black.token,{action:'clear',ply:0})).body,{expected:'',reply:''});
    const away=(token:string)=>h.json('POST','/v1/me/daily-vacation',{token,body:{}});
    assert.deepEqual((await away(viewer.token)).body,{paused:0,reserved:0,skipped:0});
    const append=h.repos.events.append.bind(h.repos.events);
    let conflict=true;
    h.repos.events.append=(...args)=>{
      if(conflict){conflict=false;throw new ConcurrencyError(accepted.body.gameId,0,1);}
      return append(...args);
    };
    assert.deepEqual((await away(black.token)).body,{paused:0,reserved:1,skipped:0});
    assert.deepEqual((await away(white.token)).body,{paused:1,reserved:0,skipped:0});
    for(const player of [black,white]){
      assert.deepEqual((await away(player.token)).body,{paused:0,reserved:0,skipped:1});
    }
    Object.assign(h.repos.events,{manageReply:async()=>{throw new ConcurrencyError(accepted.body.gameId,0,1);}});
    assert.equal((await post(black.token,save)).status,409);
    Object.assign(h.repos,{conditionalRepliesEnabled:false});
    assert.equal((await post(black.token,save)).body.error.message,'Conditional replies unavailable');
  } finally {await h.close();}
});

test('daily challenges use the correspondence pool and can be accepted asynchronously', async () => {
  const h = await startHarness();
  try {
    const white = await h.makeUser('daily-white');
    const black = await h.makeUser('daily-black');
    const created = await h.json('POST', '/v1/seeks', {
      token: white.token,
      body: { variant: 'standard', color: 'white', timeControl: daily, rated: false },
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.speed, 'correspondence');
    assert.deepEqual(created.body.timeControl, daily);
    const accepted = await h.json('POST', `/v1/seeks/${created.body.id}/accept`, { token: black.token });
    assert.equal(accepted.status, 200);
  } finally {
    await h.close();
  }
});

test('account vacation renews weekly, never double charges and caps accrual',()=>{
  const day=86_400_000;
  const start=5000;
  let balance=vacationBalance(undefined,start,true);
  assert.deepEqual(balance,{days:6,nextAt:start+7*day,until:start+day});
  assert.deepEqual(vacationBalance(balance,start+day-1,true),balance);
  for(let i=1;i<7;i++)balance=vacationBalance(balance,start+i*day,true);
  assert.equal(balance.days,0);
  assert.equal(vacationBalance(balance,start+7*day).days,1);
  assert.equal(vacationBalance(balance,start+100*day).days,14);
  const empty={days:0,nextAt:start+day,until:0};
  assert.deepEqual(vacationBalance(empty,start,true),empty);
});

test('both players can activate before a seek and inherit only the remaining hours',async()=>{
  const h=await startHarness({accessTokenTtlSec:8*86400});
  try{
    const white=await h.makeUser('away-white');
    const black=await h.makeUser('away-black');
    const at=h.clock.now();
    const day=86_400_000;
    for(const {token} of [white,black]){
      const activate=()=>h.json('POST','/v1/me/daily-vacation',{token,body:{}});
      await Promise.all([activate(),activate()]);
      assert.deepEqual((await h.json('GET','/v1/me/daily-vacation',{token})).body,
        {days:6,nextAt:at+7*day,until:at+day});
    }
    h.clock.advance(day/2);
    const seek=await h.json('POST','/v1/seeks',{token:white.token,
      body:{variant:'standard',color:'white',timeControl:daily,rated:false}});
    const accepted=await h.json('POST',`/v1/seeks/${seek.body.id}/accept`,{token:black.token});
    const events=(await h.repos.events.load(accepted.body.gameId)).map(row=>row.event);
    assert.deepEqual(events.slice(-2),[
      {type:'DailyVacation',by:'w',at:at+day/2,accountUntil:at+day,dueAt:at+2*day},
      {type:'VacationReserved',by:'b',at:at+day/2,accountUntil:at+day}
    ]);
    h.clock.advance(6.5*day);
    assert.equal((await h.json('POST','/v1/me/daily-vacation?resume=1',{token:white.token,body:{}})).status,409);
    assert.deepEqual((await h.json('GET','/v1/me/daily-vacation',{token:white.token})).body,
      {days:7,nextAt:at+14*day,until:0});
  }finally{await h.close();}
});
