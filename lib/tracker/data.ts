import { rows } from '../../db/pg';
import { unit } from '../plan';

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
  checked_at: Date | null;
  last_complete: Date | null;
  problem: string | null;
  cooldown: Date | null;
}
export async function settings() {
  const [state] = await rows<SyncState>(`
    SELECT EXISTS(SELECT FROM slack_settings WHERE enabled) AS slack_enabled,
      (SELECT post_after FROM slack_settings WHERE singleton) AS post_after,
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
export function pace(r: Entry, units: string) {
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
export async function summary() {
  const [s] = await sharedRows(
    `SELECT count(*)::int AS total,
    count(*) FILTER(WHERE started>=now()-interval '7 days')::int AS recent,
    coalesce(sum(meters),0)::float8 AS meters, coalesce(sum(seconds),0)::float8 AS seconds,
    count(DISTINCT athlete)::int AS runners FROM shared_activities($1,$2)`,
  );
  return s;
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
  const ranking = await sharedRows<Leader>(
    `SELECT name,sum(meters)::float8 AS meters,count(*)::int AS runs
    FROM shared_activities($1,$2) s WHERE is_run AND (NOT $3 OR (slack AND
      s.day > COALESCE((SELECT post_after FROM slack_settings WHERE singleton), '-infinity'::date) AND
      (s.external_id IS NULL OR NOT EXISTS (
        SELECT FROM connections c WHERE c.athlete=s.athlete AND c.imported_at >= $5
      ))))
    AND started >= $4 AND started < $5
    GROUP BY athlete,name ORDER BY meters DESC,lower(name),athlete LIMIT 10`,
    [slack, window.start, window.end],
  );
  return { ...window, ranking };
}
