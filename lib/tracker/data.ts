import { rows } from '../../db/pg';
import { add, monday, unit } from '../plan';
import { sameRun } from '../progress';

import { trackerConfig } from './config';

export async function slackEnabled(activityDay?: string) {
  const [setting] = await rows<{ enabled: boolean }>(
    'SELECT enabled FROM slack_settings WHERE singleton AND ($1::date IS NULL OR post_after IS NULL OR $1 > post_after)',
    [activityDay],
  );
  return setting?.enabled === true;
}

interface SyncState {
  slack_enabled: boolean;
  post_after: string | null;
  sync_start: Date | null;
  checked_at: Date | null;
  last_complete: Date | null;
  problem: string | null;
  cooldown: Date | null;
}
export async function settings() {
  const [state] = await rows<SyncState>(`
    SELECT EXISTS(SELECT FROM slack_settings WHERE enabled) AS slack_enabled,
      (SELECT post_after FROM slack_settings WHERE singleton) AS post_after,
      (SELECT sync_start FROM slack_settings WHERE singleton) AS sync_start,
      max(recorded_at) FILTER(WHERE kind='automatic' AND problem IS NULL) AS checked_at,
      max(recorded_at) FILTER(WHERE kind='automatic' AND complete) AS last_complete,
      (SELECT problem FROM tracker_sync_log WHERE kind!='quota' ORDER BY id DESC LIMIT 1) AS problem,
      max(cooldown) AS cooldown FROM tracker_sync_log`);
  return { ...trackerConfig(), ...state };
}
type Settings = Awaited<ReturnType<typeof settings>>;

// shared_activities uses the first two parameters for the activity filter and Slack destination.
export function sharedRows<T = Record<string, unknown>>(query: string, args: unknown[] = []) {
  const { runs_only, channel } = trackerConfig();
  return rows<T>(query, [runs_only, channel, ...args]);
}
export function syncStatus(s: Settings) {
  if (!s.enabled) return 'Paused';
  if (s.cooldown && s.cooldown > new Date()) return 'Rate limited';
  if (s.problem) return 'Check failed';
  if (!s.checked_at) return 'Pending';
  return Date.now() - s.checked_at.getTime() > (s.minutes + Math.max(2, s.minutes / 2)) * 60000
    ? 'Overdue'
    : 'Running';
}

export interface Entry {
  key: string;
  athlete: number;
  name: string;
  title: string;
  day: string;
  started: Date;
  finished: Date | null;
  meters: number;
  seconds: number;
  elevation: number | null;
  sport: string;
  slack: boolean | null;
  external_id: string | null;
  map_key: string | null;
}
export function pace(r: Pick<Entry, 'meters' | 'seconds'>, units: string) {
  if (r.meters < 100 || r.seconds <= 0) return '—';
  const n = Math.round((r.seconds * unit(units)) / r.meters);
  return Math.floor(n / 60) + ':' + String(n % 60).padStart(2, '0') + ' /' + units;
}
export function latest(limit: number, offset = 0) {
  return sharedRows<Entry>(
    'SELECT * FROM shared_activities($1,$2) ORDER BY started DESC,key DESC LIMIT $3 OFFSET $4',
    [limit, offset],
  );
}
export function totalsPeriods(today: string) {
  return {
    recent: { label: 'Last 7 days', from: add(today, -6) },
    week: { label: 'This week', from: monday(today) },
    month: { label: 'This month', from: today.slice(0, 7) + '-01' },
    year: { label: 'This year', from: today.slice(0, 4) + '-01-01' },
  };
}

type Run = Pick<Entry, 'day' | 'meters' | 'seconds'> & { id: number; reviewed: boolean };
// Personal totals include private diary entries. Sharing and Slack settings
// apply only to the community feed and leaderboard.
export async function personalTotals(uid: number, today: string, from = add(today, -6), to = today) {
  const log = await rows<Run>(
    `SELECT id,day,meters,seconds,reviewed FROM activities
       WHERE athlete=$1 AND NOT excluded AND day <= $2
     UNION ALL
     SELECT -cache_id AS id,day,meters,seconds,reviewed FROM strava_cache
       WHERE athlete=$1 AND NOT excluded AND day <= $2 AND expires>now()
       AND sport IN ('Run','TrailRun','VirtualRun')
     ORDER BY day DESC,id DESC`,
    [uid, today],
  );
  return loggedTotals(log, from, to);
}

// Both overview and the tracker query group by day with local entries first.
export function loggedTotals(log: Run[], from: string, to: string) {
  const selected = { runs: 0, meters: 0, seconds: 0 };
  const total = { ...selected };
  function count(stats: typeof total, run: Run) {
    stats.runs++;
    stats.meters += run.meters;
    stats.seconds += run.seconds;
  }
  // Local entries sort before imports on each day. Pair each at most once,
  // preserving separate same-day runs and explicit inclusion decisions.
  const unpaired: Run[] = [];
  for (const run of log) {
    if (unpaired.length && unpaired[0].day !== run.day) unpaired.length = 0;
    if (run.id > 0) unpaired.push(run);
    else if (!run.reviewed) {
      const match = unpaired.findIndex((r) => sameRun(run, r));
      if (match !== -1) {
        unpaired.splice(match, 1);
        continue;
      }
    }
    count(total, run);
    if (run.day >= from && run.day <= to) count(selected, run);
  }
  return { selected, total };
}

export type Leader = { name: string; meters: number; runs: number };
export async function leaders(slack = false, previous = false, at = new Date()) {
  // Compute boundaries on the Berlin wall clock, including DST change weeks.
  const [window] = await rows<{ start: Date; end: Date; week: string }>(
    `
    WITH boundary AS (SELECT date_trunc('week',local_now)+interval '9 hours' -
       CASE WHEN local_now < date_trunc('week',local_now)+interval '9 hours' THEN interval '7 days' ELSE interval '0 days' END AS anchor
       FROM (SELECT $1::timestamptz AT TIME ZONE 'Europe/Berlin' AS local_now) t)
    SELECT (anchor - $2::int * interval '7 days') AT TIME ZONE 'Europe/Berlin' AS start,
      (anchor + (1-$2::int) * interval '7 days') AT TIME ZONE 'Europe/Berlin' AS end,
      anchor::date AS week FROM boundary`,
    [at, previous ? 1 : 0],
  );
  // Recovery suppresses individual announcements. Only skip whole weeks that ended before sync resumed.
  const ranking = await sharedRows<Leader>(
    `SELECT s.name,sum(coalesce(raw.distance_meters,s.meters))::float8 AS meters,count(*)::int AS runs
    FROM shared_activities($1,$2) s LEFT JOIN strava_cache raw
      ON $3 AND raw.athlete=s.athlete AND raw.external_id=s.external_id
    WHERE s.is_run AND (NOT $3 OR (s.slack AND
      EXISTS (SELECT FROM slack_settings WHERE singleton
        AND (sync_start IS NULL OR sync_start < $5)
        AND (post_after IS NULL OR s.day > post_after)) AND
      (s.external_id IS NULL OR NOT EXISTS (
        SELECT FROM connections c WHERE c.athlete=s.athlete AND c.imported_at >= $5
      ))))
    AND started >= $4 AND started < $5
    GROUP BY s.athlete,s.name ORDER BY meters DESC,lower(s.name),s.athlete LIMIT 10`,
    [slack, window.start, window.end],
  );
  return { ...window, ranking };
}
