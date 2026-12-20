import { comparisonAllowed, logDays } from './strava';
import { add, monday, type Workout, type Goal, schedule, active } from './plan';
import { rows, type DB } from '../db/pg';
export interface Run {
  day: string;
  meters: number;
  seconds: number;
  kind: string;
  effort: number | null;
  title?: string | null;
  elevation?: number | null;
  shared?: boolean;
}
export interface Activity extends Run {
  id: number;
  workout: number | null;
  excluded: boolean;
  source_id: string | null;
  reviewed: boolean;
  sport?: string;
  device?: string | null;
}
const close = (a: number, b: number, tolerance: number) => Math.abs(a - b) <= b * tolerance;
type RunMeasurement = Pick<Run, 'day' | 'meters' | 'seconds'>;
export function sameRun(run: RunMeasurement, recorded: RunMeasurement) {
  return (
    recorded.day === run.day &&
    close(run.meters, recorded.meters, 0.02) &&
    close(run.seconds, recorded.seconds, 0.05)
  );
}
function possibleDuplicate(run: Run, log: Activity[]) {
  return log.find((r) => !r.excluded && sameRun(run, r));
}
function matchingWorkout(run: Run, plan: Workout[], log: Activity[]) {
  const candidates = plan.filter((w) => w.day === run.day && w.kind !== 'rest' && w.status !== 'skipped');
  const fits = candidates.filter(
    (w) =>
      (run.kind === 'run' || run.kind === w.kind) &&
      (w.meters || w.seconds) &&
      (!w.meters || close(run.meters, w.meters, 0.15)) &&
      (!w.seconds || close(run.seconds, w.seconds, 0.2)),
  );
  return fits.length === 1 && !log.some((a) => a.workout === fits[0].id && !a.excluded) ? fits[0].id : null;
}
export function match(run: Run, plan: Workout[], log: Activity[]) {
  const duplicate = !!possibleDuplicate(run, log);
  return { workout: duplicate ? null : matchingWorkout(run, plan, log), duplicate };
}
export function progress(
  plan: Workout[],
  log: Activity[],
  now: string,
  gap: boolean,
  goal: Pick<Goal, 'started' | 'day'>,
) {
  const runs = log.filter((a) => !a.excluded);
  return Array.from({ length: 4 }, (_, i) => {
    const start = add(monday(now), -7 * i),
      end = add(start, 6);
    const thisWeek = (w: { day: string }) => w.day >= start && w.day <= end && w.day <= now;
    const inGoal = (w: { day: string }) => w.day >= goal.started && w.day <= goal.day;
    const due = plan.filter((w) => thisWeek(w) && inGoal(w) && w.kind !== 'rest');
    // Weekly mileage belongs to the athlete, even when a plan starts midweek.
    const actual = runs.filter(thisWeek);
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
      goalMeters: actual.filter(inGoal).reduce((n, a) => n + a.meters, 0),
      seconds: actual.reduce((n, a) => n + a.seconds, 0),
      planned: due.reduce((n, w) => n + (w.meters || 0), 0),
      duration: due.reduce((n, w) => n + (w.seconds || 0), 0),
      missingDistance: due.some((w) => w.meters == null),
      missingTime: due.some((w) => w.seconds == null),
    };
  });
}
export async function overview(
  uid: number,
  now: string,
  goal: Goal | undefined,
  db?: DB,
  history: 'recent' | 'all' = 'recent',
) {
  const plan = goal ? await schedule(uid, goal.id, db) : [];
  // The run log UI shows recent entries. Coach also needs earlier runs and
  // completed sessions from plans that extend beyond that display window.
  const firstDay = history === 'all' ? '-infinity' : add(now, 1 - logDays);
  const recorded = await rows<Activity>(
    'SELECT * FROM activities WHERE athlete=$1 AND day BETWEEN $2 AND $3 ORDER BY day DESC,id DESC',
    [uid, firstDay, now],
    db,
  );
  const [connection] = await rows(
    'SELECT synced,problem,comparison,coaching_scope FROM connections WHERE athlete=$1',
    [uid],
    db,
  );
  const compare = Boolean(comparisonAllowed() && connection?.comparison);
  // The athlete always sees one chronological log. Only authorised runs enter analysis.
  const log = [...recorded];
  if (connection) {
    const cached = await rows<Activity>(
      `SELECT -cache_id AS id,day,meters,seconds,kind,NULL AS effort,excluded,workout,reviewed,external_id AS source_id,sport,device
 FROM strava_cache WHERE sport IN ('Run','TrailRun','VirtualRun') AND athlete=$1 AND expires>now() AND day BETWEEN $2 AND $3 ORDER BY cache_id`,
      [uid, firstDay, now],
      db,
    );
    // Different Strava IDs can be legitimate repeats. Pair each watch/manual
    // entry at most once and keep explicit athlete decisions across refreshes.
    const unpaired = [...recorded];
    for (const r of cached) {
      if (compare && !r.reviewed) {
        const duplicate = possibleDuplicate(r, unpaired);
        if (duplicate) unpaired.splice(unpaired.indexOf(duplicate), 1);
        r.workout = duplicate ? null : matchingWorkout(r, plan, log);
        r.excluded = !!duplicate;
      }
      log.push(r);
    }
    log.sort((a, b) => b.day.localeCompare(a.day));
  }
  const gap = Boolean(
    connection &&
    (connection.problem || !connection.synced || Date.now() - connection.synced.getTime() > 86400000),
  );
  const trainingLog = compare ? log : recorded;
  return {
    log,
    trainingLog,
    plan,
    connection,
    compare,
    gap,
    stats: progress(plan, trainingLog, now, gap, goal ?? { started: firstDay, day: now }),
  };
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
    `INSERT INTO activities(athlete,day,kind,meters,seconds,effort,workout,source_id,excluded,title,elevation,shared)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT(athlete,source_id) DO NOTHING`,
    [
      uid,
      run.day,
      run.kind,
      run.meters,
      run.seconds,
      run.effort,
      workout,
      source,
      duplicate,
      run.title,
      run.elevation,
      run.shared ?? false,
    ],
  );
}
