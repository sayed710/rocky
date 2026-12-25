import test from 'node:test';
import assert from 'node:assert/strict';
import { moveAudio, scheduleMove, type MoveTaps } from '../src/app/move-sounds.js';

/** A context that notes each tap (recording, start and playback rate) and each bell note. */
function fakeContext() {
  const taps: { from: unknown; at: number; rate: number }[] = [], bells: number[] = [];
  const param = () => ({ value: 0, setValueAtTime() {}, exponentialRampToValueAtTime() {}, linearRampToValueAtTime() {} });
  const node = (start: (at: number, self: { buffer: unknown; playbackRate: { value: number } }) => void) => {
    const self = { gain: param(), frequency: param(), playbackRate: param(), buffer: null as unknown,
      connect: (next: unknown) => next, start: (at: number) => start(at, self), stop() {} };
    return self;
  };
  return {
    taps, bells, destination: {}, currentTime: 5, state: 'running', close: async () => {},
    decodeAudioData: async () => ({}),
    createGain: () => node(() => {}),
    createBufferSource: () => node((at, self) => taps.push({ from: self.buffer, at, rate: self.playbackRate.value })),
    createOscillator: () => node((at) => bells.push(at)),
  };
}
function record(san: string, grade: string) {
  const ctx = fakeContext();
  scheduleMove(ctx as unknown as BaseAudioContext, { move: 'move', capture: 'capture' } as unknown as MoveTaps, 5, san, grade);
  return ctx;
}

test('an ordinary move is one tap at once, whatever its grade', () => {
  for (const grade of ['book', 'best', 'great', 'blunder']) {
    const { taps, bells } = record('Nf3', grade);
    assert.deepEqual(taps, [{ from: 'move', at: 5, rate: 1 }]);
    assert.equal(bells.length, 0);
  }
});

test('a capture has its own recording and castling lands twice', () => {
  assert.deepEqual(record('Nxd5', 'best').taps, [{ from: 'capture', at: 5, rate: 1 }]);
  assert.equal(record('O-O', 'best').taps.length, 2);
});

test('check is one heavier tap with no notes; mate adds a heavy second tap and an echo', () => {
  const check = record('Rxe8+', 'best'), mate = record('Re8#', 'best');
  assert.equal(check.taps.length, 1);
  assert.equal(check.taps[0]!.from, 'capture');
  assert.ok(check.taps[0]!.rate < 1);
  assert.equal(check.bells.length, 0);
  assert.equal(mate.taps.length, 2);
  assert.deepEqual(mate.taps[0], { from: 'move', at: 5, rate: 1 });
  assert.ok(mate.taps[1]!.at > 5 && mate.taps[1]!.rate < 1);
  assert.ok(mate.bells.length > 0 && Math.min(...mate.bells) > 5);
});

test('only a brilliant move adds the chime, after its tap', () => {
  const { taps, bells } = record('Re7', 'brilliant');
  assert.equal(taps.length, 1);
  assert.ok(bells.length > 0 && Math.min(...bells) > 5);
});

test('moves passed while the recordings load stay silent, and a failed load is tried again', async (t) => {
  const ctx = fakeContext();
  const saved = { fetch: globalThis.fetch, AudioContext: (globalThis as Record<string, unknown>).AudioContext };
  t.after(() => Object.assign(globalThis, saved));
  let loads = 0;
  Object.assign(globalThis, {
    AudioContext: function () { return ctx; },
    fetch: async () => { if (++loads <= 2) throw new Error('offline'); return { arrayBuffer: async () => new ArrayBuffer(0) }; },
  });
  const sounds = moveAudio();
  await sounds.play('e4', 'best');
  assert.equal(ctx.taps.length, 0);
  await Promise.all([sounds.play('e4', 'best'), sounds.play('e5', 'best'), sounds.play('Nf3', 'best')]);
  assert.equal(ctx.taps.length, 1);
  assert.equal(loads, 4);
  const late = sounds.play('Nc6', 'best');
  sounds.close();
  await late;
  assert.equal(ctx.taps.length, 1);
});

test('sound is on until it is turned off, and the choice is kept', () => {
  const saved = new Map<string, string>();
  const win = { localStorage: { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => { saved.set(key, value); } } } as unknown as Window;
  let changes = 0;
  const sounds = moveAudio(win, () => { changes++; });
  assert.equal(sounds.on, true);
  sounds.toggle();
  assert.deepEqual([sounds.on, changes, moveAudio(win).on], [false, 1, false]);
  sounds.toggle();
  assert.equal(moveAudio(win).on, true);
});
