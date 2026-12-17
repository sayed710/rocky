import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseTimeControl } from '../src/domain';
import { pgnTimeControl } from '../src/game-export/finished-game-pgn';
import { startHarness } from './helpers';

const daily = { kind: 'daily', initialMs: 86_400_000, incrementMs: 0, delayMs: 0 } as const;

test('daily is fixed per move and exports as one move per day', () => {
  assert.deepEqual(parseTimeControl(daily), daily);
  assert.equal(pgnTimeControl(daily), '1/86400');
  for (const key of ['initialMs', 'incrementMs', 'delayMs']) {
    assert.throws(() => parseTimeControl({ ...daily, [key]: 1 }));
  }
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
