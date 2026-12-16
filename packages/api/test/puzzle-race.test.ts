import {strict as assert} from 'node:assert';
import {test} from 'node:test';
import {Position} from '@chess-platform/core';
import {createRace,joinRace,memoryRaces,raceView,submitRace} from '../src/puzzle-race';

test('each race position has a mate and both players see the same board',async()=>{
  const row=joinRace(await createRace(memoryRaces(),'a',0),'b',1);
  for(let seed=0;seed<480;seed++){
    const race={...row,seed};
    const view=raceView(race,'a',race.start);
    assert.equal(view.fen,raceView(race,'b',race.start).fen);
    const pos=Position.fromFen(view.fen);
    const mate=pos.legalMoves().find(m=>{
      const outcome=pos.play(m).status();
      return outcome.over&&outcome.reason==='checkmate';
    });
    assert.ok(mate,view.fen);
    const after=submitRace(race,'a',race.start,0,pos.toUci(mate));
    assert.equal(after.host.score,1);
    assert.equal(after.guest?.score,0);
    assert.throws(()=>submitRace(after,'a',race.start,0,pos.toUci(mate)));
  }
});

test('a private race protects seats, countdown, deadline and retained results',async()=>{
  const store=memoryRaces();
  const invite=await createRace(store,'a',0);
  assert.equal(raceView(invite,'a',0).fen,'');
  await assert.rejects(createRace(store,'a',100));
  assert.throws(()=>joinRace(invite,'a',0));
  assert.throws(()=>joinRace(invite,'b',300000));
  const race=await store.update(invite.code,r=>joinRace(r,'b',100));
  assert.throws(()=>joinRace(race,'c',101));
  assert.throws(()=>raceView(race,'c',4100));
  assert.equal(raceView(race,'a',4099).fen,'');
  const pos=Position.fromFen(raceView(race,'a',4100).fen);
  const move=pos.toUci(pos.legalMoves()[0]!);
  for(const now of [4099,94100])assert.throws(()=>submitRace(race,'a',now,0,move));
  assert.throws(()=>submitRace(race,'a',4100,0,'a1a1'));
  assert.equal(raceView(race,'b',94100).phase,'finished');
  await createRace(store,'a',94101);
  assert.equal((await store.get(race.code))?.code,race.code);
});
