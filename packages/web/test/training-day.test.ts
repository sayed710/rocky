import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ENDGAMES } from '../src/app/endgame-catalog.js';
import type { Slip } from '../src/app/insight-slips.js';
import { OPENINGS } from '../src/app/opening-catalog.js';
import { lineKey } from '../src/app/opening-play.js';
import { rememberSolved, type Solved } from '../src/app/practice-progress.js';
import {
  daysInARow, didExercise, doneOf, endgameOfTheDay, fitSteps, isFinished, localDay, nextStep, openingOfTheDay, planDay, planFor, readTraining, slipId, slipsOfTheDay, type PlanFacts,
} from '../src/app/training-day.js';
import { stepName, stepReason } from '../src/app/training-words.js';

function fakeWindow(): Window {
  const kept = new Map<string, string>();
  return {
    localStorage: { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => { kept.set(key, value); } },
    dispatchEvent: () => true,
  } as unknown as Window;
}
const FACTS: PlanFacts = { slips: 9, due: 0, opening: { kind: 'openings', count: 2, id: 'italian' }, endgame: { kind: 'endgames', count: 1, id: 'queen' } };
const kinds = (day: number, minutes: 10 | 20 | 40, facts = FACTS): string[] => planFor(day, minutes, facts).map(({ kind }) => kind);

test('a short plan takes turns, and a long one has it all', () => {
  assert.deepEqual([0, 1, 2].map((day) => kinds(day, 10)[2]), ['slips', 'openings', 'endgames']);
  assert.deepEqual(kinds(1, 20), ['daily', 'puzzles', 'slips', 'endgames']);
  assert.deepEqual(kinds(1, 40), ['daily', 'puzzles', 'slips', 'openings', 'endgames', 'game']);
});

test('mistakes that are due again come before those known from the openings, and none is made up', () => {
  assert.deepEqual(planFor(0, 20, { ...FACTS, due: 2 })[2], { kind: 'mistakes', count: 2 });
  assert.ok(!kinds(0, 40, { ...FACTS, slips: 0 }).includes('slips'));
});

test('what is done counts once, before the plan is made too, and the last step finishes the day', () => {
  const win = fakeWindow(), day = localDay();
  didExercise(win, 'puzzles', 'a');
  didExercise(win, 'puzzles', 'a');
  planDay(win, 10, [{ kind: 'puzzles', count: 2 }, { kind: 'endgames', count: 1 }]);
  assert.equal(nextStep(readTraining(win).today)?.kind, 'puzzles');
  didExercise(win, 'puzzles', 'b');
  assert.deepEqual(readTraining(win).finished, []);
  rememberSolved(win, 'endgames', 'queen', 1);
  const training = readTraining(win);
  assert.ok(isFinished(training.today));
  assert.deepEqual(training.finished, [day]);
  assert.equal(daysInARow(training), 1);
  assert.deepEqual(readTraining(win, day + 1).today, { day: day + 1, steps: [], did: {} });
  assert.equal(daysInARow(readTraining(win, day + 1)), 1);
  assert.equal(daysInARow(readTraining(win, day + 2)), 0);
});

test('an endgame practised once more counts for the day although it was solved before', () => {
  const win = fakeWindow();
  rememberSolved(win, 'endgames', 'queen', 2);
  assert.deepEqual(readTraining(win).today.did.endgames, ['queen']);
});

test('a step for one opening is not done with another, and one practised today goes into a new plan', () => {
  const win = fakeWindow(), step = { kind: 'openings', count: 2, id: 'italian' } as const;
  didExercise(win, 'openings', 'ruy-lopez/Main');
  didExercise(win, 'openings', 'italian/Main');
  assert.equal(doneOf(readTraining(win).today, step), 1);
  assert.equal(openingOfTheDay(1, new Map(), undefined, { openings: ['ruy-lopez/Main'] }).id, 'ruy-lopez');
  assert.equal(endgameOfTheDay(1, new Map(), { endgames: [ENDGAMES[5]!.id] }).id, ENDGAMES[5]!.id);
});

test('a plan never asks for more mistakes than are left', () => {
  const steps = [{ kind: 'slips', count: 3 }, { kind: 'mistakes', count: 2 }, { kind: 'puzzles', count: 5 }] as const, day = { day: 1, steps, did: { slips: ['a'] } };
  assert.deepEqual(fitSteps(day, { slips: 1, mistakes: 0 }), [{ kind: 'slips', count: 2 }, { kind: 'puzzles', count: 5 }]);
  assert.deepEqual(fitSteps(day, { slips: 9, mistakes: undefined }), steps);
});

test('a browser that stores nothing still follows the plan for the visit', () => {
  const win = { get localStorage(): Storage { throw new Error('blocked'); }, dispatchEvent: () => true } as unknown as Window;
  planDay(win, 10, [{ kind: 'endgames', count: 1, id: 'queen' }]);
  rememberSolved(win, 'endgames', 'queen', 2);
  assert.deepEqual(readTraining(win).finished, [localDay()]);
});

test('broken or foreign storage gives an empty day', () => {
  const win = fakeWindow();
  for (const kept of ['{', 'null', '{"today":{"day":1},"finished":"x"}', '[]']) {
    win.localStorage.setItem('morphy.training', kept);
    assert.deepEqual(readTraining(win).finished, []);
    assert.deepEqual(readTraining(win).today.steps, []);
  }
});

test('the endgame of the day is the next one not solved, then one solved with help', () => {
  const all = new Map<string, Solved>(ENDGAMES.map(({ id }) => [id, 2]));
  assert.equal(endgameOfTheDay(5, new Map([[ENDGAMES[0]!.id, 2]])).id, ENDGAMES[1]!.id);
  assert.equal(endgameOfTheDay(5, new Map([...all, [ENDGAMES[7]!.id, 1]])).id, ENDGAMES[7]!.id);
  assert.equal(endgameOfTheDay(5, all).id, ENDGAMES[5]!.id);
});

test('the opening that costs points is taught first, for the right side, until it is learned', () => {
  const ruy = { family: 'Ruy Lopez', white: true, moves: ['e2e4', 'e7e5', 'g1f3', 'b8c6', 'f1b5'] };
  assert.deepEqual(openingOfTheDay(1, new Map(), { family: 'Scandinavian Defense', white: false, moves: ['e2e4', 'd7d5'] }), { kind: 'openings', count: 2, id: 'scandinavian', mine: true });
  assert.deepEqual(openingOfTheDay(1, new Map(), ruy), { kind: 'openings', count: 2, id: 'ruy-lopez', mine: true });
  assert.equal(openingOfTheDay(1, new Map(), { family: 'Rare', white: false, moves: ['a2a4', 'h7h5'] }).mine, undefined);
  // Begun goes on before a new one starts.
  const [, second] = OPENINGS;
  assert.equal(openingOfTheDay(1, new Map([[lineKey(second!, second!.lines[0]!), 2]])).id, second!.id);
});

test('repeated mistakes come round over the days, without those done today', () => {
  const slips = Array.from({ length: 7 }, (_, i) => ({ position: `p${i}`, uci: 'e2e4' }) as Slip);
  const today = { day: 0, steps: [{ kind: 'slips' as const, count: 3 }], did: {} };
  assert.deepEqual(slipsOfTheDay(slips, today).map(({ position }) => position), ['p0', 'p1', 'p2']);
  assert.deepEqual(slipsOfTheDay(slips, { ...today, day: 1 }).map(({ position }) => position), ['p3', 'p4', 'p5']);
  assert.deepEqual(slipsOfTheDay(slips, { ...today, did: { slips: [slipId(slips[0]!)] } }).map(({ position }) => position), ['p1', 'p2']);
});

test('every step has a name and a reason in both languages', () => {
  for (const step of [...planFor(1, 40, FACTS), ...planFor(1, 40, { ...FACTS, due: 1 })]) {
    for (const ar of [true, false]) assert.ok(stepName(step, ar) && stepReason(step, ar) && !/undefined|: $/.test(stepName(step, ar)));
  }
});
