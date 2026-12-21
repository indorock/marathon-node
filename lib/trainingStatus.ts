import { add, diff, distance, type Goal } from './plan';
import type { Snapshot } from './coach';
import type { Activity } from './progress';

export type TrainingStatus = {
  label: string;
  reason: string;
  tone: 'neutral' | 'steady' | 'caution' | 'rest';
  abovePlan?: boolean;
};

const unknown = (reason: string): TrainingStatus => ({ label: 'No status', tone: 'neutral', reason });
const meters = (runs: Activity[]) => runs.reduce((n, r) => n + r.meters, 0);

// Require repeated efforts of similar length and intensity in both fortnights.
// This is a pace observation, not an estimate of oxygen uptake or race readiness.
function paceTrend(runs: Activity[], now: string): TrainingStatus | undefined {
  const latest = runs.find((r) => r.effort && r.seconds && r.kind !== 'benchmark' && r.kind !== 'race');
  if (!latest || diff(now, latest.day) > 6) return;
  const matched = runs.filter(
    (r) =>
      r.kind === latest.kind &&
      r.effort === latest.effort &&
      r.seconds > 0 &&
      Math.abs(r.meters - latest.meters) <= latest.meters * 0.15,
  );
  const recent = matched.filter((r) => diff(now, r.day) < 14);
  const prior = matched.filter((r) => diff(now, r.day) >= 14);
  if (new Set(recent.map((r) => r.day)).size < 2 || new Set(prior.map((r) => r.day)).size < 2) return;
  const pace = (group: Activity[]) => group.reduce((n, r) => n + r.seconds, 0) / meters(group);
  const change = pace(recent) / pace(prior) - 1;
  if (Math.abs(change) < 0.05) return;
  return {
    label: change < 0 ? 'Productive' : 'Slowing',
    tone: change < 0 ? 'steady' : 'caution',
    reason: `Your pace was ${Math.round(Math.abs(change) * 100)}% ${change < 0 ? 'faster' : 'slower'} at the same reported effort on similar runs over the last two weeks.`,
  };
}

// Use only the log authorised for coaching. Never count future workouts as missed.
export function trainingStatus(
  goal: Pick<Goal, 'day' | 'started' | 'template'>,
  data: Pick<Snapshot, 'trainingLog' | 'plan' | 'gap' | 'compare' | 'log'>,
  now: string,
  units: string,
): TrainingStatus {
  const start = add(now, -6);
  const historyStart = add(now, -27);
  if (goal.day <= now)
    return goal.day === now
      ? { label: 'Race day', tone: 'rest', reason: 'Today’s race is outside your usual training load.' }
      : {
          label: 'Race complete',
          tone: 'neutral',
          reason: 'Choose your next goal to track a new training cycle.',
        };
  if (data.gap) return unknown('Your run sync is incomplete. Check your log before comparing distances.');
  if (!data.compare && data.log.some((r) => r.id < 0 && !r.excluded && r.day >= historyStart && r.day <= now))
    return unknown('Some runs are in your log only. Check your plan comparison settings in Coach.');
  const runs = data.trainingLog.filter((r) => !r.excluded && r.day <= now && r.day >= historyStart);
  const recent = runs.filter((r) => r.day >= start);
  const due = data.plan.filter(
    (w) => w.kind !== 'rest' && w.day >= goal.started && w.day >= start && w.day <= now,
  );
  if (recent.some((r) => r.kind === 'race'))
    return {
      label: 'Recovery',
      tone: 'rest',
      reason: 'You logged a race in the last seven days. Race distance can distort a normal training week.',
    };
  if (!runs.length) return unknown('Log a run to start tracking your training.');
  if (goal.template && due.length) {
    if (due.some((w) => !w.meters || w.kind === 'race'))
      return unknown('Some sessions lack a comparable distance for the last seven days.');
    if (due.some((w) => w.status === 'done' && !runs.some((r) => r.workout === w.id)))
      return unknown('A completed session has no linked distance. Check your run log.');
    const actual = meters(recent.filter((r) => r.day >= goal.started));
    const planned = due.reduce((n, w) => n + w.meters!, 0);
    const comparison = `You logged ${distance(actual, units)} against ${distance(planned, units)} due over the last seven days of this plan.`;
    if (actual * 100 > planned * 115)
      return { label: 'Above plan', tone: 'caution', reason: comparison, abovePlan: true };
    // An unfinished workout today is still available to the runner.
    const outstanding = due
      .filter((w) => w.day === now && w.status === 'planned' && !recent.some((r) => r.workout === w.id))
      .reduce((n, w) => n + w.meters!, 0);
    if (actual * 100 < (planned - outstanding) * 85)
      return {
        label: 'Below plan',
        tone: 'caution',
        reason: `You logged ${distance(actual, units)} against ${distance(planned - outstanding, units)} due so far. Check for missing runs.`,
      };
    if (planned === outstanding && !actual)
      return unknown('Today’s run is still ahead. Log it to compare with the plan.');
    if (outstanding && actual * 100 < planned * 85)
      return {
        label: 'On track',
        tone: 'steady',
        reason: `You logged ${distance(actual, units)} in the last seven days. Today’s planned ${distance(outstanding, units)} is still open.`,
      };
    const previousStart = add(start, -7);
    const prior = data.plan.filter(
      (w) => w.kind !== 'rest' && w.day >= goal.started && w.day >= previousStart && w.day < start,
    );
    if (
      prior.length &&
      prior.every((w) => w.meters && w.kind !== 'race') &&
      planned <= prior.reduce((n, w) => n + w.meters!, 0) * 0.8
    ) {
      return {
        label: diff(goal.day, now) <= 14 ? 'Tapering' : 'Recovery',
        tone: 'rest',
        reason: 'Your plan calls for a lighter seven days and your distance is in range.',
      };
    }
    const trend = paceTrend(runs, now);
    if (trend) return { ...trend, reason: 'Your distance is on plan. ' + trend.reason };
    return { label: 'On track', tone: 'steady', reason: comparison };
  }

  // Before the first workout or without a plan, compare with consecutive logged weeks.
  const baseline: number[] = [];
  for (let week = 1; week <= 3; week++) {
    const from = add(start, -7 * week);
    const until = add(from, 7);
    const total = meters(runs.filter((r) => r.day >= from && r.day < until));
    if (!total) break;
    baseline.push(total);
  }
  if (!baseline.length) return unknown('Log runs across two consecutive weeks to compare your distance.');
  const typical = baseline.reduce((n, value) => n + value, 0) / baseline.length;
  const actual = meters(recent);
  const reference =
    baseline.length === 1
      ? `${distance(typical, units)} the week before`
      : `a weekly average of ${distance(typical, units)} over the previous ${baseline.length} weeks`;
  const reason = `You logged ${distance(actual, units)} in the last seven days compared with ${reference}.`;
  if (actual * 100 > typical * 115) return { label: 'Higher load', tone: 'caution', reason };
  if (actual * 100 < typical * 85) return { label: 'Reduced load', tone: 'neutral', reason };
  return paceTrend(runs, now) ?? { label: 'Maintaining', tone: 'steady', reason };
}
