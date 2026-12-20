import { createHash } from 'node:crypto';
import { pool, rows } from '../../db/pg';
import { sync } from '../strava';
import { leaders, settings, sharedRows, type Entry } from './data';
import {
  postActivity,
  type SlackActivity,
  postSlackMessage,
  recap,
  SlackDeliveryUncertainError,
  SlackSyncDisabled,
} from './slack';

export async function deliver(
  channel: string,
  key: string,
  athlete: number | null,
  message: SlackActivity | ReturnType<typeof recap>,
) {
  const claimed = await rows(
    `INSERT INTO tracker_deliveries(key,athlete)
     SELECT $1,$2 FROM slack_settings WHERE enabled
       AND ($3::date IS NULL OR post_after IS NULL OR $3 > post_after)
       AND ($3::date IS NULL OR slack_run_allowed($4,$5,$2,$3))
     ON CONFLICT DO NOTHING RETURNING key`,
    [
      key,
      athlete,
      'blocks' in message ? null : message.day,
      'blocks' in message ? null : message.key,
      'blocks' in message ? null : message.started,
    ],
  );
  if (!claimed.length) return false;
  try {
    const token = process.env.SLACK_BOT_TOKEN!;
    if ('blocks' in message) await postSlackMessage(token, channel, message.text, message.blocks);
    else await postActivity(token, channel, message);
  } catch (e) {
    // Only an explicit rejection is safe to retry.
    if (!(e instanceof SlackDeliveryUncertainError))
      await rows('DELETE FROM tracker_deliveries WHERE key=$1', [key]);
    if (e instanceof SlackSyncDisabled) return false;
    throw e;
  }
  await rows('UPDATE tracker_deliveries SET sent=true WHERE key=$1', [key]);
  return true;
}

export async function poll(days?: number) {
  const kind = days ? 'manual' : 'automatic';
  const lock = await pool.connect();
  let locked = false;
  const result = { status: 'completed', checked: 0, posted: 0, failures: 0, weekly: false };
  try {
    locked = (await lock.query('SELECT pg_try_advisory_lock(934203) AS held')).rows[0].held;
    if (!locked) return { ...result, status: 'busy' };
    const config = await settings();
    if (!days && !config.enabled) return { ...result, status: 'paused' };
    if (!days && config.checked_at && Date.now() - config.checked_at.getTime() < config.minutes * 60000)
      return { ...result, status: 'not-due' };
    if (config.cooldown && config.cooldown > new Date())
      return { ...result, status: 'rate-limited', retryAt: config.cooldown };

    // Keep an overlap for late uploads. Only successful automatic delivery
    // advances the cursor, so a failed feed or a manual poll cannot skip runs.
    const since = (date: Date | null) => (date ? Math.ceil((Date.now() - date.getTime()) / 86400000) + 2 : 2);
    const lookback = days ?? Math.min(30, Math.max(2, since(config.last_complete)));
    const unavailable: number[] = [];
    const connections = await rows(
      `SELECT athlete, last_check FROM connections ORDER BY last_check NULLS FIRST,athlete`,
    );
    for (const c of connections) {
      const window = days ?? Math.max(lookback, since(c.last_check));
      const status = await sync(c.athlete, !!days, Math.min(120, window + 1));
      if (status === 'limited')
        return { ...result, status: 'rate-limited', retryAt: (await settings()).cooldown };
      if (status !== 'synced') unavailable.push(c.athlete);
    }
    result.failures = unavailable.length;
    const candidates = await sharedRows<Pick<Entry, 'key' | 'athlete' | 'external_id' | 'slack'>>(
      `SELECT key,athlete,external_id,slack FROM shared_activities($1,$2)
      WHERE started>=now()-make_interval(days=>$3)
      AND ($4::date IS NULL OR day > $4)
      AND slack_run_allowed(key,started,athlete,day)
      AND (finished IS NULL OR finished<=now()-interval '30 minutes')
      ORDER BY started,key`,
      [lookback, config.post_after],
    );
    result.checked = candidates.length;
    if (config.slack_enabled && config.channel && process.env.SLACK_BOT_TOKEN) {
      if (!days && !result.failures) {
        const results = await leaders(true, true);
        if (results.ranking.length)
          result.weekly = await deliver(config.channel, 'week-' + results.week, null, recap(results));
      }
      for (const entry of candidates) {
        if (!entry.slack || (entry.external_id && unavailable.includes(entry.athlete))) continue;
        // Recheck the runner's channel and eligibility immediately before posting.
        const key = createHash('sha256').update(entry.key).digest('hex');
        const [r] = await sharedRows<SlackActivity>(
          `SELECT s.*, raw.distance_meters,raw.elevation_gain_meters,raw.route
          FROM shared_activities($1,$2) s LEFT JOIN strava_cache raw
          ON raw.athlete=s.athlete AND raw.external_id=s.external_id
          WHERE s.slack AND s.key=$3 AND NOT EXISTS(SELECT FROM tracker_deliveries WHERE key=$4)
          AND (s.external_id IS NULL OR EXISTS (
            SELECT FROM connections c WHERE c.athlete=s.athlete AND c.problem IS NULL
            AND (c.imported_at IS NULL OR s.started>=c.imported_at)
          ))
          AND (finished IS NULL OR finished<=now()-interval '30 minutes')`,
          [entry.key, key],
        );
        if (r && (await deliver(config.channel, key, r.athlete, r))) result.posted++;
      }
    }
    await rows('INSERT INTO tracker_sync_log(kind,complete) VALUES($1,$2)', [kind, result.failures === 0]);
    // Preserve the most recent automatic check and catch-up cursor through extended outages.
    await rows(`DELETE FROM tracker_sync_log WHERE recorded_at < now()-interval '30 days'
      AND (cooldown IS NULL OR cooldown<=now())
      AND id NOT IN (SELECT id FROM tracker_sync_log WHERE kind='automatic' AND problem IS NULL ORDER BY id DESC LIMIT 1)
      AND id NOT IN (SELECT id FROM tracker_sync_log WHERE kind='automatic' AND complete ORDER BY id DESC LIMIT 1)`);
    return result;
  } catch (e) {
    console.error('Community sync failed', e instanceof Error ? e.name : 'unknown');
    const problem =
      e instanceof SlackDeliveryUncertainError
        ? 'Slack delivery uncertain. Check the channel before retrying.'
        : 'Sync failed. Check Slack access and worker logs.';
    await rows('INSERT INTO tracker_sync_log(kind,problem) VALUES($1,$2)', [kind, problem]);
    return { ...result, status: 'failed' };
  } finally {
    try {
      if (locked) await lock.query('SELECT pg_advisory_unlock(934203)');
      lock.release();
    } catch {
      lock.release(true);
    }
  }
}
