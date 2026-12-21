import test from 'node:test';
import assert from 'node:assert/strict';
import { trainingStatus } from '../lib/trainingStatus';
import type { Workout } from '../lib/plan';
import type { Activity } from '../lib/progress';

const now = '2026-12-21';
const day = (offset: number) => new Date(Date.parse(now) + offset * 86400000).toISOString().slice(0, 10);
const goal = { template: 'marathon', started: day(-35), day: day(50) };
function run(offset: number, meters = 5000, seconds = 1500): Activity {
  return {
    id: offset,
    day: day(offset),
    meters,
    seconds,
    kind: 'easy',
    effort: 4,
    excluded: false,
    workout: null,
    reviewed: true,
    source_id: null,
  };
}
function session(offset: number, meters: number | null): Workout {
  const item = { day: day(offset), meters, seconds: null, kind: 'easy', description: 'Easy run' };
  return { ...item, id: offset, goal: 1, baseline: item, status: 'planned' };
}
function data(log: Activity[], plan: Workout[] = []) {
  return { trainingLog: log, plan, gap: false, compare: true, log };
}
const status = (log: Activity[], plan: Workout[] = []) =>
  trainingStatus(goal, data(log, plan), now, 'km').label;

test('rolling plan comparisons include unlinked runs, avoid future distance and allow today to finish', () => {
  const plan = [session(-6, 5000), session(-2, 5000), session(1, 10000)];
  for (const [meters, label] of [
    [8499, 'Below plan'],
    [8500, 'On track'],
    [11500, 'On track'],
    [11501, 'Above plan'],
  ] as const) {
    assert.equal(
      status([run(-1, meters), run(-7, 10000), run(1), { ...run(-1), excluded: true }], plan),
      label,
    );
  }
  assert.equal(status([run(-1, 10000)], [...plan, session(0, 10000)]), 'On track');
  assert.equal(status([run(-1, 1000)], [...plan, session(0, 10000)]), 'Below plan');
  assert.match(trainingStatus(goal, data([run(-1, 10000)], plan), now, 'mi').reason, /6.21 mi/);
  assert.equal(status([run(-1)], [session(-1, null)]), 'No status');
  assert.equal(status([run(-1)], [{ ...session(-2, 8000), status: 'done' }]), 'No status');
});

test('lighter plans, race weeks and incomplete data do not get a misleading training label', () => {
  const plan = [session(-8, 10000), session(-1, 5000)];
  const current = data([run(-1)], plan);
  assert.equal(status(current.log, plan), 'Recovery');
  assert.equal(trainingStatus({ ...goal, day: day(10) }, current, now, 'km').label, 'Tapering');
  assert.equal(status([{ ...run(-1), kind: 'race' }], plan), 'Recovery');
  assert.equal(status([], plan), 'No status');
  assert.equal(trainingStatus(goal, { ...current, gap: true }, now, 'km').label, 'No status');
  assert.equal(
    trainingStatus(goal, { ...current, compare: false, trainingLog: [] }, now, 'km').label,
    'No status',
  );
});

test('before training starts, compare recent weeks or repeated runs at matching effort', () => {
  assert.equal(status([run(0)]), 'No status');
  assert.equal(status([run(0), run(-8)]), 'Maintaining');
  assert.equal(status([run(0, 8000), run(-8)], [session(5, 5000)]), 'Higher load');
  assert.equal(status([run(0, 3000), run(-8)]), 'Reduced load');
  const log = (seconds: number) => [run(0, 5000, seconds), run(-8, 5000, seconds), run(-15), run(-23)];
  assert.equal(status(log(1300)), 'Productive');
  assert.equal(status(log(1700)), 'Slowing');
  assert.equal(status(log(1700).map((r, i) => (i > 1 ? { ...r, effort: 8 } : r))), 'Maintaining');
});
