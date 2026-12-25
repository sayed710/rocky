import { describe, it, before, after } from 'node:test';
import * as assert from 'node:assert/strict';
import { startHarness, type Harness } from './helpers';
import { DurableGameLauncher } from '../src/tournament/durable-launcher';

describe('Tournament API', () => {
  let h: Harness;
  let userToken: string;
  let directorToken: string;
  let userId: string;
  let directorId: string;

  before(async () => {
    h = await startHarness();
    const u = await h.makeUser('alice');
    userToken = u.token;
    userId = u.userId;

    const d = await h.makeUser('bob_dir', ['user', 'tournament_director']);
    directorToken = d.token;
    directorId = d.userId;
  });

  after(async () => {
    await h.close();
  });

  it('rejects creation by non-director', async () => {
    const res = await h.json('POST', '/v1/tournaments', {
      token: userToken,
      body: { name: 'My Tourney', format: 'round_robin', variant: 'standard', timeControl: { kind: 'increment', initialMs: 300000, incrementMs: 2000, delayMs: 0 } },
    });
    assert.equal(res.status, 403);
  });

  it('allows creation by director', async () => {
    const res = await h.json('POST', '/v1/tournaments', {
      token: directorToken,
      body: { name: 'My Tourney', format: 'round_robin', variant: 'standard', timeControl: { kind: 'increment', initialMs: 300000, incrementMs: 2000, delayMs: 0 } },
    });
    if (res.status !== 201) console.error('round_robin creation error:', res.body);
    assert.equal(res.status, 201);
    assert.equal(res.body.name, 'My Tourney');
    assert.equal(res.body.format, 'round_robin');
    assert.equal(res.body.state, 'registration');
    assert.equal(res.body.participants.length, 0);
  });

  it('runs a full tournament lifecycle', async () => {
    // 1. Create a 3-round swiss
    const createRes = await h.json('POST', '/v1/tournaments', {
      token: directorToken,
      body: {
        name: 'Rapid Swiss',
        format: 'swiss',
        variant: 'standard',
        rounds: 3,
        timeControl: { kind: 'increment', initialMs: 600000, incrementMs: 5000, delayMs: 0 },
      },
    });
    if (createRes.status !== 201) console.error('swiss creation error:', createRes.body);
    assert.equal(createRes.status, 201);
    const tId = createRes.body.id;

    // 2. Register participants
    const u2 = await h.makeUser('charlie');
    const u3 = await h.makeUser('dave');

    // Director registers self
    await h.json('POST', `/v1/tournaments/${tId}/participants`, { token: directorToken });
    // User registers self
    await h.json('POST', `/v1/tournaments/${tId}/participants`, { token: userToken });
    // Director registers someone else
    await h.json('POST', `/v1/tournaments/${tId}/participants`, {
      token: directorToken,
      body: { playerId: u2.userId },
    });
    // Another user registers self
    await h.json('POST', `/v1/tournaments/${tId}/participants`, { token: u3.token });

    // Verify list
    const getRes = await h.json('GET', `/v1/tournaments/${tId}`);
    assert.equal(getRes.body.participants.length, 4);

    // 3. Start tournament
    const startRes = await h.json('POST', `/v1/tournaments/${tId}/start`, { token: directorToken });
    assert.equal(startRes.status, 200);
    assert.equal(startRes.body.state, 'running');

    // 4. Fetch rounds
    const roundsRes = await h.json('GET', `/v1/tournaments/${tId}/rounds`);
    assert.equal(roundsRes.status, 200);
    assert.equal(roundsRes.body.length, 1);
    const round1 = roundsRes.body[0];
    assert.equal(round1.roundIndex, 0);
    assert.equal(round1.pairings.length, 2);

    // 5. Record results
    const r1Res = await h.json('POST', `/v1/tournaments/${tId}/rounds/0/results`, {
      token: directorToken,
      body: { pairingIndex: 0, result: 'white_win' },
    });
    assert.equal(r1Res.status, 200);

    const r2Res = await h.json('POST', `/v1/tournaments/${tId}/rounds/0/results`, {
      token: directorToken,
      body: { pairingIndex: 1, result: 'black_win' },
    });
    assert.equal(r2Res.status, 200);

    // After resolving all pairings, it should advance round
    const roundsRes2 = await h.json('GET', `/v1/tournaments/${tId}/rounds`);
    assert.equal(roundsRes2.body.length, 2);

    // 6. Check standings
    const standingsRes = await h.json('GET', `/v1/tournaments/${tId}/standings`);
    assert.equal(standingsRes.status, 200);
    assert.equal(standingsRes.body.length, 4);
    assert.equal(standingsRes.body[0].points, 1); // 1 win
    assert.equal(standingsRes.body[1].points, 1); // 1 win
    assert.equal(standingsRes.body[2].points, 0);
    assert.equal(standingsRes.body[3].points, 0);

    // 7. Check list summary
    const listRes = await h.json('GET', '/v1/tournaments');
    assert.equal(listRes.status, 200);
    assert.equal(listRes.body.length, 2); // My Tourney + Rapid Swiss
    assert.equal(listRes.body[0].id, tId); // Newest first
    assert.equal(listRes.body[0].state, 'running');
    assert.equal(listRes.body[0].participantCount, 4);
  });

  it('launches games and records results by game ID', async () => {
    // 1. Create a 3-player round robin (so there's a bye)
    const createRes = await h.json('POST', '/v1/tournaments', {
      token: directorToken,
      body: {
        name: 'Game Link Tourney',
        format: 'round_robin',
        variant: 'standard',
        timeControl: { kind: 'sudden_death', initialMs: 300000, incrementMs: 0, delayMs: 0 },
      },
    });
    assert.equal(createRes.status, 201);
    const tId = createRes.body.id;

    // 2. Register participants
    const u2 = await h.makeUser('eve');
    const u3 = await h.makeUser('frank');

    await h.json('POST', `/v1/tournaments/${tId}/participants`, { token: userToken }); // alice
    await h.json('POST', `/v1/tournaments/${tId}/participants`, { token: u2.token }); // eve
    await h.json('POST', `/v1/tournaments/${tId}/participants`, { token: u3.token }); // frank

    // 3. Start tournament
    const startRes = await h.json('POST', `/v1/tournaments/${tId}/start`, { token: directorToken });
    assert.equal(startRes.status, 200);

    // 4. Fetch rounds and check game IDs
    const roundsRes = await h.json('GET', `/v1/tournaments/${tId}/rounds`);
    assert.equal(roundsRes.status, 200);
    assert.equal(roundsRes.body.length, 1);
    
    const r0 = roundsRes.body[0];
    
    // There should be 1 game pairing and 1 bye pairing
    const gamePairing = r0.pairings.find((p: any) => p.kind === 'game');
    const byePairing = r0.pairings.find((p: any) => p.kind === 'bye');
    
    assert.ok(gamePairing);
    assert.ok(byePairing);
    assert.ok(gamePairing.gameId, 'Game pairing should have a generated gameId');
    assert.equal(byePairing.gameId, undefined, 'Bye pairing has no gameId');

    // 5. Non-director fails to record result
    const badRes = await h.json('POST', `/v1/tournaments/${tId}/games/${gamePairing.gameId}/result`, {
      token: userToken,
      body: { result: 'white_win' },
    });
    assert.equal(badRes.status, 403);

    // 6. Unknown game ID returns 404
    const notFoundRes = await h.json('POST', `/v1/tournaments/${tId}/games/game-does-not-exist/result`, {
      token: directorToken,
      body: { result: 'white_win' },
    });
    assert.equal(notFoundRes.status, 404);

    // 7. Record result by game ID
    const r1Res = await h.json('POST', `/v1/tournaments/${tId}/games/${gamePairing.gameId}/result`, {
      token: directorToken,
      body: { result: 'white_win' },
    });
    assert.equal(r1Res.status, 200);

    // After resolving the single game pairing, the round is complete, so round 2 should be launched.
    const roundsRes2 = await h.json('GET', `/v1/tournaments/${tId}/rounds`);
    assert.equal(roundsRes2.body.length, 2);
    
    const r1 = roundsRes2.body[1];
    const gamePairingR1 = r1.pairings.find((p: any) => p.kind === 'game');
    assert.ok(gamePairingR1);
    assert.ok(gamePairingR1.gameId, 'Next round should also be launched with gameIds');
  });
  it('runs a basic arena lifecycle through the API', async () => {
    // 1. Create an arena
    const createRes = await h.json('POST', '/v1/tournaments', {
      token: directorToken,
      body: {
        name: 'Rapid Arena',
        format: 'arena',
        variant: 'standard',
        durationMs: 3600000,
        timeControl: { kind: 'increment', initialMs: 600000, incrementMs: 5000, delayMs: 0 },
      },
    });
    if (createRes.status !== 201) console.error('arena creation error:', createRes.body);
    assert.equal(createRes.status, 201);
    const id = createRes.body.id;
    assert.equal(createRes.body.format, 'arena');
    assert.equal(createRes.body.durationMs, 3600000);

    // 2. Register players
    await h.json('POST', `/v1/tournaments/${id}/participants`, { token: userToken });
    const u2 = await h.makeUser('arena_bob');
    await h.json('POST', `/v1/tournaments/${id}/participants`, { token: u2.token });
    
    // 3. Start
    const startRes = await h.json('POST', `/v1/tournaments/${id}/start`, { token: directorToken });
    assert.equal(startRes.status, 200);
    assert.equal(startRes.body.state, 'running');

    // 4. Standings
    const stdRes = await h.json('GET', `/v1/tournaments/${id}/standings`);
    assert.equal(stdRes.status, 200);
    assert.equal(stdRes.body.length, 2);
    assert.equal(stdRes.body[0].gamesPlayed, 0);

    // 5. Withdraw
    const wdRes = await h.json('DELETE', `/v1/tournaments/${id}/participants/${userId}`, { token: userToken });
    assert.equal(wdRes.status, 200);
  });

  it('rejects arena creation without a durationMs', async () => {
    const res = await h.json('POST', '/v1/tournaments', {
      token: directorToken,
      body: {
        name: 'No Duration Arena',
        format: 'arena',
        variant: 'standard',
        timeControl: { kind: 'increment', initialMs: 600000, incrementMs: 5000, delayMs: 0 },
      },
    });
    assert.equal(res.status, 422);
  });

  it('keeps the name of the daily arena for the site', async () => {
    const res = await h.json('POST', '/v1/tournaments', {
      token: directorToken,
      body: { name: 'Daily Arena 2026-12-26', format: 'round_robin', variant: 'standard', timeControl: { kind: 'increment', initialMs: 600000, incrementMs: 5000, delayMs: 0 } },
    });
    assert.equal(res.status, 422);
  });

  it('rejects an invalid tiebreakOrder entry', async () => {
    const res = await h.json('POST', '/v1/tournaments', {
      token: directorToken,
      body: {
        name: 'Bad Tiebreak',
        format: 'round_robin',
        variant: 'standard',
        timeControl: { kind: 'increment', initialMs: 300000, incrementMs: 2000, delayMs: 0 },
        tiebreakOrder: ['sonneborn_berger', 'not_a_real_tiebreak'],
      },
    });
    assert.equal(res.status, 422);
  });

  it('rejects round-based result recording on an arena', async () => {
    const createRes = await h.json('POST', '/v1/tournaments', {
      token: directorToken,
      body: {
        name: 'Arena No Rounds',
        format: 'arena',
        variant: 'standard',
        durationMs: 3600000,
        timeControl: { kind: 'increment', initialMs: 600000, incrementMs: 5000, delayMs: 0 },
      },
    });
    assert.equal(createRes.status, 201);
    const id = createRes.body.id;

    // The round-based "record result" route does not apply to arenas: the
    // service refuses to load an arena as a round-based tournament (409).
    const res = await h.json('POST', `/v1/tournaments/${id}/rounds/0/results`, {
      token: directorToken,
      body: { pairingIndex: 0, result: 'white_win' },
    });
    assert.equal(res.status, 409);
  });

  it('records an arena game result by game id and relaunches the freed players', async () => {
    const createRes = await h.json('POST', '/v1/tournaments', {
      token: directorToken,
      body: {
        name: 'Arena By-Game Result',
        format: 'arena',
        variant: 'standard',
        durationMs: 3600000,
        timeControl: { kind: 'increment', initialMs: 600000, incrementMs: 5000, delayMs: 0 },
      },
    });
    assert.equal(createRes.status, 201);
    const id = createRes.body.id;

    const carol = await h.makeUser('arena_carol');
    const dave = await h.makeUser('arena_dave');
    await h.json('POST', `/v1/tournaments/${id}/participants`, { token: carol.token });
    await h.json('POST', `/v1/tournaments/${id}/participants`, { token: dave.token });

    const startRes = await h.json('POST', `/v1/tournaments/${id}/start`, { token: directorToken });
    assert.equal(startRes.status, 200);

    // Starting an arena pairs the two available players and launches a game.
    const snap = (await h.tournamentRepo.findById(id))!.snapshot as any;
    assert.equal(snap.gameLinks.length, 1);
    const [pairingId, gameId] = snap.gameLinks[0];
    const white = snap.activeGames[pairingId].white;

    // An unknown game id on an arena is a 404, not a 409/500.
    const missingRes = await h.json('POST', `/v1/tournaments/${id}/games/not-a-game/result`, {
      token: directorToken,
      body: { result: 'white_win' },
    });
    assert.equal(missingRes.status, 404);

    const resultRes = await h.json('POST', `/v1/tournaments/${id}/games/${gameId}/result`, {
      token: directorToken,
      body: { result: 'white_win' },
    });
    assert.equal(resultRes.status, 200);
    assert.equal(resultRes.body.format, 'arena');

    const stdRes = await h.json('GET', `/v1/tournaments/${id}/standings`);
    assert.equal(stdRes.status, 200);
    const winner = stdRes.body.find((s: any) => s.playerId === white);
    assert.equal(winner.points, 2);
    assert.equal(winner.gamesPlayed, 1);

    // The freed players are immediately re-paired into a fresh game.
    const after = (await h.tournamentRepo.findById(id))!.snapshot as any;
    assert.equal(after.gameLinks.length, 1);
    assert.notEqual(after.gameLinks[0][1], gameId);
  });

  it('serves the live view for an arena', async () => {
    const createRes = await h.json('POST', '/v1/tournaments', {
      token: directorToken,
      body: {
        name: 'Arena Live View',
        format: 'arena',
        variant: 'standard',
        durationMs: 3600000,
        timeControl: { kind: 'increment', initialMs: 600000, incrementMs: 5000, delayMs: 0 },
      },
    });
    assert.equal(createRes.status, 201);
    const id = createRes.body.id;

    const erin = await h.makeUser('arena_erin');
    await h.json('POST', `/v1/tournaments/${id}/participants`, { token: erin.token });

    const liveRes = await h.json('GET', `/v1/tournaments/${id}/live`);
    assert.equal(liveRes.status, 200);
    assert.ok(Array.isArray(liveRes.body.games));
    assert.equal(liveRes.body.standings.length, 1);
    assert.equal(liveRes.body.standings[0].playerId, erin.userId);
  });
});

describe('daily competitions',()=>{
  it('inherits vacation only with explicit pairing support and leaves ordinary append heads intact',async()=>{
    const h=await startHarness();
    try{
      const a=await h.makeUser('weeklywhite');
      const b=await h.makeUser('weeklyblack');
      const day=86400000;
      const start=h.clock.now();
      await h.repos.events.vacation(a.userId,start,true);
      await h.repos.events.vacation(b.userId,start,true);
      h.clock.advance(1000);
      for(const enabled of [true,false]){
        const launcher=new DurableGameLauncher(h.repos.events,h.clock,undefined,enabled);
        const {gameId}=await launcher.launch({tournamentId:'weekly',matchId:String(enabled),attempt:0,
          variant:'standard',white:a.userId,black:b.userId,timeControl:{kind:'daily',initialMs:day,delayMs:0,incrementMs:0}});
        const rows=await h.repos.events.load(gameId);
        assert.deepEqual(rows.map(r=>r.event.type),enabled?['GameCreated','DailyVacation','VacationReserved']:['GameCreated']);
        const pause=rows[1]?.event;
        if(pause?.type==='DailyVacation')assert.equal(pause.dueAt,start+2*day);
      }
    }finally{await h.close();}
  });
  it('allows daily Swiss and round robin, keeps live arenas out and lists the daily marker',async()=>{
    const h=await startHarness();
    try{
      const {token}=await h.makeUser('tdaily',['user','tournament_director']);
      const timeControl={kind:'daily',initialMs:86400000,incrementMs:0,delayMs:0};
      for(const format of ['swiss','round_robin','arena']){
        const result=await h.json('POST','/v1/tournaments',{token,body:{name:'Daily '+format,format,variant:'standard',timeControl,
          ...(format==='swiss'?{rounds:2}:{}),...(format==='arena'?{durationMs:3600000}:{})}});
        assert.equal(result.status,format==='arena'?422:201);
      }
      const list=await h.json('GET','/v1/tournaments');
      assert.deepEqual(list.body.map((t:{daily:boolean})=>t.daily),[true,true]);
    }finally{await h.close();}
  });

  it('scores completed rated games by Monday UTC boundary and preserves the previous season',async()=>{
    const h=await startHarness();
    try{
      const a=await h.makeUser('leagueone');
      const b=await h.makeUser('leaguetwo');
      const start=Date.UTC(2026,11,14);
      h.clock.set(start+100);
      for(const [i,offset] of [-1,0,10,20].entries()){
        const id='league-'+i;
        await h.repos.games.start({id,variant:'standard',rated:i!==3,speed:'correspondence',
          whiteId:a.userId,blackId:b.userId,startedAt:new Date(start-200)});
        await h.repos.games.finish(id,{result:i===2?'1/2-1/2':'1-0',termination:'resignation',plyCount:8,lastSeq:9,endedAt:new Date(start+offset)});
      }
      const current=await h.json('GET','/v1/league');
      assert.equal(current.body.start,start);
      assert.deepEqual(current.body.standings.map((r:{points:number})=>r.points),[4,1]);
      const previous=await h.json('GET','/v1/league?ago=1');
      assert.equal(previous.body.end,start);
      assert.equal(previous.body.standings[0].points,3);
      assert.equal((await h.json('GET','/v1/league?ago=13')).status,422);
      h.clock.advance(604800000);
      assert.deepEqual((await h.json('GET','/v1/league')).body.standings,[]);
      assert.deepEqual((await h.json('GET','/v1/league?ago=1')).body,current.body);
    }finally{await h.close();}
  });
});
