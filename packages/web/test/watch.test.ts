import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseRoute, routeToPath } from '../src/app/router.js';
import { speedFrom } from '../src/app/watch-page.js';

test('the page of live games has one address, and only a speed it offers', () => {
  assert.deepEqual(parseRoute('/watch'), { name: 'watch' });
  assert.equal(routeToPath({ name: 'watch' }), '/watch');
  assert.deepEqual(parseRoute('/watch/more'), { name: 'not-found' });
  assert.equal(speedFrom('?speed=blitz'), 'blitz');
  assert.deepEqual(['', '?speed=', '?speed=warp', '?speed=ultrabullet'].map(speedFrom), [null, null, null, null]);
});
