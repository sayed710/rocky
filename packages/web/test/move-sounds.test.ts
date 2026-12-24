import test from 'node:test';
import assert from 'node:assert/strict';
import { scheduleMove } from '../src/app/move-sounds.js';

/** Records when each source starts and stops; every node connects to the next. */
function record(san: string, grade: string) {
  const starts: number[] = [], stops: number[] = [], peaks: number[] = [];
  const param = () => ({ value: 0, setValueAtTime() {}, exponentialRampToValueAtTime() {}, linearRampToValueAtTime(peak: number) { peaks.push(peak); } });
  const node = () => ({
    gain: param(), frequency: param(), Q: param(), type: '', buffer: null,
    connect: (next: unknown) => next, start: (at: number) => starts.push(at), stop: (at: number) => stops.push(at),
  });
  const ctx = {
    sampleRate: 1000, destination: {}, createGain: node, createOscillator: node, createBiquadFilter: node, createBufferSource: node,
    createBuffer: (_: number, length: number) => ({ getChannelData: () => new Float32Array(length) }),
  };
  scheduleMove(ctx as unknown as BaseAudioContext, 5, san, grade);
  return { hits: new Set(starts).size, first: Math.min(...starts), length: Math.max(...stops) - 5, peaks };
}

test('an ordinary move is one short knock, whatever its grade', () => {
  for (const grade of ['book', 'best', 'great', 'blunder']) {
    const sound = record('Nf3', grade);
    assert.equal(sound.hits, 1);
    assert.equal(sound.first, 5);
    assert.ok(sound.length < 0.15);
  }
});

test('captures and castling land twice', () => {
  assert.equal(record('Nxd5', 'best').hits, 2);
  assert.equal(record('O-O', 'best').hits, 2);
});

test('only a brilliant move adds the chime, after its knock', () => {
  const brilliant = record('Re7', 'brilliant');
  assert.equal(brilliant.hits, 5);
  assert.ok(brilliant.length > 0.6 && brilliant.length < 1);
  assert.equal(record('Re7', 'great').hits, 1);
});

test('check rings once more and mate rings longer', () => {
  assert.equal(record('Re8+', 'best').hits, 2);
  assert.ok(record('Re8#', 'best').length > record('Re8+', 'best').length);
});
