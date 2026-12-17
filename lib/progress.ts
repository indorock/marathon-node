import { comparisonAllowed } from './strava';
import { add, monday, type Workout, type Goal, schedule, active } from './plan';
import { rows, type DB } from '../db/pg';
export interface Run {
  day: string;
  meters: number;
  seconds: number;
  kind: string;
  effort: number | null;
}
export interface Activity extends Run {
  id: number;
  workout: number | null;
  excluded: boolean;
  source_id: string | null;
  reviewed: boolean;
}
const close = (a: number, b: number, tolerance: number) => Math.abs(a - b) <= b * tolerance;
export function match(run: Run, plan: Workout[], log: Activity[]) {
  const duplicate = log.find(
    (r) =>
      !r.excluded &&
      r.day === run.day &&
      close(run.meters, r.meters, 0.02) &&
      close(run.seconds, r.seconds, 0.05),
  );
  const candidates = plan.filter((w) => w.day === run.day && w.kind !== 'rest' && w.status !== 'skipped');
  const fits = candidates.filter(
    (w) =>
      (run.kind === 'run' || run.kind === w.kind) &&
      (w.meters || w.seconds) &&
      (!w.meters || close(run.meters, w.meters, 0.15)) &&
      (!w.seconds || close(run.seconds, w.seconds, 0.2)),
  );
  const workout =
    fits.length === 1 && !log.some((a) => a.workout === fits[0].id && !a.excluded) ? fits[0].id : null;
  return { workout: duplicate ? null : workout, duplicate: !!duplicate };
}
export function progress(plan: Workout[], log: Activity[], now: string, gap: boolean, goal: Goal) {
  const runs = log.filter((a) => !a.excluded);
  return Array.from({ length: 4 }, (_, i) => {
    const start = add(monday(now), -7 * i),
      end = add(start, 6);
    const inside = (w: { day: string }) =>
      w.day >= start && w.day <= end && w.day <= now && w.day >= goal.started && w.day <= goal.day;
    const due = plan.filter((w) => inside(w) && w.kind !== 'rest');
    const actual = runs.filter(inside);
    const done = due.filter((w) => w.status === 'done' || runs.some((a) => a.workout === w.id));
    const missed = due.filter((w) => !done.includes(w) && w.day < now && w.status !== 'skipped');
    return {
      start,
      due,
      actual,
      done,
      missed: gap ? [] : missed,
      unknown: gap ? missed : [],
      skipped: due.filter((w) => w.status === 'skipped'),
      extra: actual.filter((a) => !a.workout && a.reviewed),
      review: actual.filter((a) => !a.workout && !a.reviewed),
      long: due.filter((w) => w.kind === 'long').length,
      longDone: done.filter((w) => w.kind === 'long').length,
      meters: actual.reduce((n, a) => n + a.meters, 0),
      seconds: actual.reduce((n, a) => n + a.seconds, 0),
      planned: due.reduce((n, w) => n + (w.meters || 0), 0),
      duration: due.reduce((n, w) => n + (w.seconds || 0), 0),
      missingDistance: due.some((w) => w.meters == null),
      missingTime: due.some((w) => w.seconds == null),
    };
  });
}
export async function overview(uid: number, now: string, goal: Goal, db?: DB) {
  const plan = await schedule(uid, goal.id, db);
  const log = await rows<Activity>(
    'SELECT * FROM activities WHERE athlete=$1 AND day>=$2 ORDER BY day DESC,id DESC',
    [uid, add(now, -120)],
    db,
  );
  const [connection] = await rows(
    'SELECT synced,problem,comparison FROM connections WHERE athlete=$1',
    [uid],
    db,
  );
  const compare = Boolean(comparisonAllowed() && connection?.comparison);
  // Match at read time so cache expiry, changes and manual corrections take effect immediately.
  if (compare) {
    const cached = await rows<Activity>(
      `SELECT -cache_id AS id,day,meters,seconds,kind,NULL AS effort,excluded,workout,reviewed,external_id AS source_id
 FROM strava_cache WHERE athlete=$1 AND expires>now() ORDER BY cache_id`,
      [uid],
      db,
    );
    for (const r of cached) {
      if (!r.reviewed) {
        const candidate = match(r, plan, log);
        r.workout = candidate.workout;
        r.excluded = candidate.duplicate;
      }
      log.push(r);
    }
    log.sort((a, b) => b.day.localeCompare(a.day));
  }
  const gap = Boolean(
    connection &&
    (connection.problem || !connection.synced || Date.now() - connection.synced.getTime() > 86400000),
  );
  return { log, plan, connection, compare, gap, stats: progress(plan, log, now, gap, goal) };
}
export async function record(db: DB, uid: number, run: Run, source: string | null) {
  const goal = await active(uid, db);
  const plan = goal ? await schedule(uid, goal.id, db) : [];
  const existing = await rows<Activity>(
    'SELECT * FROM activities WHERE athlete=$1 AND day=$2',
    [uid, run.day],
    db,
  );
  const { duplicate, workout } = match(run, plan, existing);
  await db.query(
    `INSERT INTO activities(athlete,day,kind,meters,seconds,effort,workout,source_id,excluded)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT(athlete,source_id) DO NOTHING`,
    [uid, run.day, run.kind, run.meters, run.seconds, run.effort, workout, source, duplicate],
  );
}
