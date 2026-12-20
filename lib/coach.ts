import { createHash } from 'node:crypto';
import { z } from 'zod';
import { rows, type DB } from '../db/pg';
import { add, diff, distance, duration, dow, monday, type Session, type Athlete, type Goal } from './plan';
import type { overview, Activity } from './progress';
import { comparisonAllowed } from './strava';

export const report = z.object({
  fatigue: z.coerce.number().int().min(0).max(10),
  soreness: z.coerce.number().int().min(0).max(10),
  effort: z.coerce.number().int().min(0).max(10),
  minutes: z.coerce.number().int().min(0).max(1440),
  injury: z.literal('on').optional(),
  overtrained: z.literal('on').optional(),
});
type Report = z.infer<typeof report>;
export type Check = { id: number; day: string; report: Report };
export type Snapshot = Awaited<ReturnType<typeof overview>>;
export type Proposal = {
  id: number;
  workout: number;
  goal: number;
  fingerprint: string;
  replacement: Session;
  reason: string;
};
export async function checks(uid: number, db?: DB) {
  return rows<Check>('SELECT id,day,report FROM checkins WHERE athlete=$1 ORDER BY id DESC', [uid], db);
}
export function safety(checkins: Check[], now: string) {
  const latest = checkins[0];
  const r = latest?.report;
  const recent = latest && diff(now, latest.day) <= 3;
  const injury = !!r?.injury,
    severe = !!r?.overtrained || !!(recent && (r.fatigue >= 8 || r.soreness >= 8));
  return {
    injury,
    severe,
    light: recent && (r.fatigue >= 5 || r.soreness >= 5 || r.effort >= 9),
    minutes: recent ? r.minutes : 0,
    warning: injury
      ? 'You reported an injury. Pause running and seek assessment from a qualified health professional before returning.'
      : severe
        ? 'High fatigue or overtraining reported. Prioritise rest and seek professional advice if symptoms persist.'
        : '',
  };
}
export function fingerprint(g: Goal, now: string, s: Snapshot, c: Check[]) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        g.version,
        now,
        s.plan,
        s.trainingLog,
        c,
        s.gap,
        s.compare && s.connection.coaching_scope,
      ]),
    )
    .digest('hex');
}
export function feasibility(g: Goal, log: Activity[], now: string, units = 'km') {
  const race = log.find(
    (a) =>
      !a.excluded &&
      ['benchmark', 'race'].includes(a.kind) &&
      diff(now, a.day) <= 84 &&
      a.meters >= g.distance * 0.45 &&
      a.meters <= g.distance * 1.1,
  );
  if (!race)
    return 'There is not enough evidence to judge the target. Log a recent race or benchmark near half to full goal distance.';
  const estimate = Math.round(race.seconds * (g.distance / race.meters) ** 1.06);
  const verdict =
    estimate > g.target * 1.05
      ? 'The target looks unlikely on current evidence.'
      : estimate > g.target
        ? 'The target is ambitious.'
        : 'The target looks plausible, with no guarantee.';
  return (
    verdict +
    ' Your ' +
    race.day +
    ' ' +
    distance(race.meters, units) +
    ' in ' +
    duration(race.seconds) +
    ' suggests roughly ' +
    duration(estimate) +
    '. This estimate can be optimistic over longer distances. Reassess ' +
    (diff(g.day, now) > 21 ? 'in two weeks.' : 'before race day.')
  );
}
// Compare the most recent seven days of training against work due, including
// unlinked runs. Skip uncertain totals, races and normal distance variation.
function volumeReview(s: Snapshot, g: Goal, now: string, units: string) {
  if (s.gap || !g.template || now >= g.day) return;
  const start = add(now, -6);
  const due = s.stats.flatMap((week) => week.due).filter((w) => w.day >= start);
  if (!due.length || due.some((w) => !w.meters || w.kind === 'race')) return;
  const planned = due.reduce((sum, w) => sum + w.meters!, 0);
  const actual = s.trainingLog
    .filter((r) => !r.excluded && r.day >= start && r.day >= g.started && r.day <= now)
    .reduce((sum, r) => sum + r.meters, 0);
  if (actual <= planned * 1.15) return;
  return (
    'You logged ' +
    distance(actual, units) +
    ' against ' +
    distance(planned, units) +
    ' due over the last seven days of this plan.'
  );
}
export function summary(g: Goal, s: Snapshot, c: Check[], now: string, user: Pick<Athlete, 'units'>) {
  const due = s.stats.flatMap((x) => x.due),
    done = s.stats.flatMap((x) => x.done),
    missed = s.stats.flatMap((x) => [...x.missed, ...x.skipped]);
  const recorded = s.trainingLog.filter((a) => !a.excluded && a.day <= now);
  const logOnly = !s.compare && s.log.some((r) => r.id < 0 && !r.excluded);
  const logNotice = logOnly
    ? 'Your Strava runs are saved in your run log. ' +
      (comparisonAllowed()
        ? 'Turn on plan comparison on the Coach page to include them in your training review.'
        : 'This site can only use manual and watch runs for coaching.')
    : '';
  const runs = recorded.filter((a) => diff(now, a.day) < 28);
  const long = runs
    .filter((a) => a.kind === 'long' || done.some((w) => w.id === a.workout && w.kind === 'long'))
    .slice(0, 2);
  const pair = runs.filter((r) => r.effort && r.kind !== 'race' && r.kind !== 'benchmark');
  const first = pair[0],
    other = pair.slice(1).find((r) => r.kind === first.kind && r.effort === first.effort);
  const pace = (r: Activity) => duration(Math.round((r.seconds * userUnit) / r.meters)).replace(/^00:/, '');
  const userUnit = user.units === 'mi' ? 1609.344 : 1000;
  const { warning, light } = safety(c, now);
  const latestDone = [...done].sort((a, b) => a.day.localeCompare(b.day)).at(-1);
  const comparable = s.stats.filter((w) => !w.missingDistance && w.planned > 0);
  const total = comparable.reduce((n, w) => n + w.planned, 0);
  const volume = comparable.reduce((n, w) => n + w.goalMeters, 0);
  const over = volumeReview(s, g, now, user.units);
  const latest = recorded[0];
  const logSummary = latest
    ? recorded.length +
      (recorded.length === 1 ? ' run' : ' runs') +
      (logOnly ? ' available to Coach. Latest included run · ' : ' in your training log. Latest run · ') +
      latest.day +
      ' · ' +
      distance(latest.meters, user.units) +
      ' in ' +
      duration(latest.seconds) +
      '.'
    : '';
  const progressDetails = [
    s.stats[0].actual.length
      ? 'This week you logged ' +
        distance(s.stats[0].meters, user.units) +
        ' in ' +
        duration(s.stats[0].seconds) +
        '.'
      : '',
    over,
    s.connection && !s.compare
      ? 'Confirmed workouts count towards completion. Distance and pace comparisons use manual and watch entries only.'
      : total
        ? 'Recorded ' +
          distance(volume, user.units) +
          ' against ' +
          distance(total, user.units) +
          ' due in weeks with known distances.'
        : '',
    due.length
      ? done.length + ' of ' + due.length + ' scheduled runs completed in the last four calendar weeks.'
      : 'No sessions due yet.',
    done.length ? 'Most recent completed session: ' + latestDone?.description + '.' : '',
    s.gap
      ? 'Sync incomplete. Check your log before drawing conclusions.'
      : missed.length
        ? 'Missed, skipped or unlogged: ' +
          missed
            .slice(0, 3)
            .map((w) => w.day + ' ' + w.description)
            .join(', ') +
          '. Check your log first.'
        : '',
    long.length
      ? 'Recent long runs, newest first: ' + long.map((a) => distance(a.meters, user.units)).join(', ') + '.'
      : '',
    other
      ? 'At effort ' +
        first.effort +
        '/10, pace changed from ' +
        pace(other) +
        ' to ' +
        pace(first) +
        ' per ' +
        user.units +
        '.'
      : 'Log comparable runs with effort to track pace changes.',
  ]
    .filter(Boolean)
    .join(' ');
  const action =
    warning ||
    (g.day < now
      ? 'Race date passed. Review your training and choose a new goal.'
      : g.day === now
        ? 'Race day. Check your plan and how you feel.'
        : !g.template
          ? 'Choose a matching plan or keep a manual run log.'
          : over
            ? 'You’re above plan. Review a lighter next session with the coach.'
            : light
              ? 'Consider an easier session and check in again.'
              : missed.length
                ? 'Resume without adding missed distance.'
                : 'Keep the next planned recovery day.');
  return {
    consistency: [logNotice, logSummary, progressDetails].filter(Boolean).join(' '),
    logNotice,
    progressDetails,
    logSummary,
    goal: feasibility(g, s.trainingLog, now, user.units),
    recovery: warning || (over ? over + ' Check how you feel before your next run.' : ''),
    action,
    warning,
    missed,
    days: diff(g.day, now),
  };
}
export function suggest(
  g: Goal,
  s: Snapshot,
  c: Check[],
  now: string,
  user: Athlete,
  question: string,
  alternate = false,
  selected?: number,
) {
  const state = safety(c, now);
  const over = volumeReview(s, g, now, user.units);
  const pending = s.plan.filter(
    (w) =>
      w.day >= now &&
      w.status === 'planned' &&
      !['race', 'rest'].includes(w.kind) &&
      !s.trainingLog.some((a) => a.workout === w.id && !a.excluded),
  );
  const tomorrow = /tomorrow/i.test(question),
    interval = /interval/i.test(question);
  const w =
    pending.find((w) => w.id === selected) ||
    pending.find(
      (w) => (!tomorrow || w.day === add(now, 1)) && (!interval || /repeat|interval/i.test(w.kind)),
    ) ||
    pending[0];
  if (!w) return;
  const rest = { day: w.day, kind: 'rest', description: 'Rest and reassess', meters: 0, seconds: 0 };
  if (state.warning) return { w, replacement: rest, reason: state.warning };
  const move = /move|reschedule|later|postpone/i.test(question) || !user.available.includes(dow(w.day));
  if (move && !alternate && !state.minutes) {
    const slot = s.plan.find(
      (r) =>
        r.kind === 'rest' &&
        r.status === 'planned' &&
        r.day > w.day &&
        diff(r.day, w.day) <= 7 &&
        user.available.includes(dow(r.day)) &&
        !s.plan.some(
          (x) =>
            x.id !== w.id &&
            x.kind !== 'rest' &&
            x.status === 'planned' &&
            (r.day === x.day ||
              (Math.abs(diff(r.day, x.day)) <= 1 && !['easy', 'run', 'recovery'].includes(x.kind))),
        ),
    );
    if (slot)
      return {
        w,
        replacement: {
          day: slot.day,
          kind: w.kind,
          description: w.description,
          meters: w.meters,
          seconds: w.seconds,
        },
        reason: 'Move to an available rest day away from demanding sessions. Keep the original day free.',
      };
  }
  if ((alternate || move || /rest|skip/i.test(question)) && !state.minutes)
    return { w, replacement: rest, reason: 'Keep a recovery day without stacking sessions.' };
  if (state.minutes && (!w.seconds || w.seconds > state.minutes * 60))
    return {
      w,
      replacement: {
        day: w.day,
        kind: 'easy',
        description: 'Easy run, up to ' + state.minutes + ' minutes',
        meters: null,
        seconds: state.minutes * 60,
      },
      reason: 'Stay within your reported time.',
    };
  if (
    over ||
    state.light ||
    /easier|reduce|shorter|tired|fatigue/i.test(question) ||
    s.stats.some((x) => x.missed.length + x.skipped.length > 0)
  ) {
    const meters = w.meters ? Math.round(0.7 * w.meters) : null;
    if (!meters)
      return { w, replacement: rest, reason: over || 'Recovery option while training load is uncertain.' };
    return {
      w,
      replacement: {
        day: w.day,
        kind: 'easy',
        description: distance(meters, user.units) + ' easy run',
        meters,
        seconds: null,
      },
      reason: over
        ? over + ' Make the next run shorter and easier.'
        : 'Reduce the next session to allow recovery. No catch-up distance.',
    };
  }
}
export function impact(plan: Session[], before: Session, after: Session, units: string) {
  return [...new Set([monday(before.day), monday(after.day)])]
    .map((start) => {
      const total = (list: Session[]) => {
        const week = list.filter((w) => monday(w.day) === start);
        return (
          distance(
            week.reduce((n, w) => n + (w.meters ?? 0), 0),
            units,
          ) + (week.some((w) => w.meters == null) ? ' + unknown' : '')
        );
      };
      return start + ' · ' + total(plan) + ' → ' + total(plan.map((w) => (w === before ? after : w)));
    })
    .join(' / ');
}
