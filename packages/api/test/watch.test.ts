import test from 'node:test';
import assert from 'node:assert/strict';
import { Game, type GameEvent } from '@chess-platform/game';
import { startHarness } from './helpers.js';

const START = Date.parse('2026-12-26T12:00:00.000Z');
const BLITZ = { kind: 'increment', initialMs: 180_000, incrementMs: 2_000, delayMs: 0 } as const;
const id = (n: number): string => `0190a000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const SHUFFLE = ['g1f3', 'g8f6', 'f3g1', 'f6g8', 'g1f3', 'g8f6', 'e2e4', 'e7e5', 'f1c4', 'f8c5'];

test('live games are listed with their boards and clocks, then the ones that ended', async () => {
  const h = await startHarness();
  try {
    const [rana, omar] = [await h.makeUser('watch_rana'), await h.makeUser('watch_omar')];
    await h.repos.ratings.upsert({ userId: rana.userId, variant: 'standard', speed: 'blitz', rating: 1812, rd: 50, vol: 0.06 });
    const put = async (n: number, moves: readonly string[], over: { speed?: 'blitz' | 'rapid'; rated?: boolean; end?: boolean } = {}): Promise<void> => {
      const { speed = 'blitz', rated = false, end = false } = over;
      const players = { white: rana.userId, black: omar.userId };
      let { game, events } = Game.create({ gameId: id(n), players, timeControl: BLITZ, at: START }) as { game: Game; events: readonly GameEvent[] };
      const log = [...events];
      let at = h.clock.now() - moves.length * 1_000;
      for (const uci of moves) { ({ game, events } = game.playMove(uci, at += 1_000)); log.push(...events); }
      if (end) { ({ events } = game.resign('b', at)); log.push(...events); }
      await h.repos.games.start({ id: id(n), variant: 'standard', rated, speed, whiteId: players.white, blackId: players.black, startedAt: new Date(START) });
      await h.repos.events.append(id(n), -1, log);
    };
    await put(1, ['e2e4']);
    await put(2, ['d2d4'], { rated: true });
    await put(3, ['c2c4'], { speed: 'rapid' });
    await put(4, SHUFFLE, { end: true });

    h.clock.advance(5_000);
    const { status, body } = await h.json('GET', '/v1/games/live');
    assert.equal(status, 200);
    assert.deepEqual(body.live.map((shown: any) => shown.game.id), [id(2), id(1), id(3)], 'rated first, and nothing that is over although its row does not say so yet');
    const [first] = body.live;
    assert.deepEqual([first.game.whiteHandle, first.game.whiteRating, first.game.blackHandle, first.game.blackRating], ['watch_rana', 1812, 'watch_omar', null]);
    assert.ok(first.fen.startsWith('rnbqkbnr/pppppppp/8/8/3P4/'));
    assert.deepEqual([first.lastMove, first.running, first.clock.b], ['d2d4', 'b', 175_000]);
    assert.deepEqual(body.finished, []);

    // The answer is shared for a moment, but its clocks are never behind.
    h.clock.advance(1_000);
    await h.repos.games.finish(id(4), { result: '1-0', termination: 'resignation', plyCount: SHUFFLE.length, lastSeq: 11, endedAt: new Date(START) });
    const again = (await h.json('GET', '/v1/games/live')).body;
    assert.equal(again.live[0].clock.b, 174_000);
    assert.deepEqual(again.finished, []);
    h.clock.advance(30_000);
    const later = (await h.json('GET', '/v1/games/live')).body;
    assert.deepEqual([later.finished[0].game.id, later.finished[0].game.result, later.finished[0].running, later.finished[0].lastMove], [id(4), '1-0', null, 'f8c5']);

    assert.deepEqual((await h.json('GET', '/v1/games/live?speed=rapid')).body.live.map((shown: any) => shown.game.id), [id(3)]);
    assert.equal((await h.json('GET', '/v1/games/live?speed=slow')).status, 422);
    assert.equal((await h.json('GET', '/v1/games/live?player=watch_omar')).body.live.length, 3);
    await h.makeUser('watch_idle');
    assert.deepEqual((await h.json('GET', '/v1/games/live?player=watch_idle')).body, { live: [], finished: [] });
    assert.equal((await h.json('GET', '/v1/games/live?player=nobody_at_all')).status, 404);
    h.clock.advance(180_000);
    assert.deepEqual((await h.json('GET', '/v1/games/live')).body.live, [], 'a game whose clock ran out is not running');
  } finally {
    await h.close();
  }
});
