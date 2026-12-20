import { encrypt, decrypt } from './credentials';
import { createHmac } from 'node:crypto';
import { z } from 'zod';
import { rows, transaction, type DB } from '../db/pg';
import { Problem, origin, token } from './auth';
import { trackerConfig } from './tracker/config';
import { rateLimitReset } from './tracker/quota';
import { add, today } from './plan';
import { Router } from 'express';

declare module 'express-session' {
  interface SessionData {
    strava?: { state: string; uid: number; until: number; comparison: boolean; fromCoach: boolean };
  }
}
// Requires an operator-specific agreement covering private analysis and retained coach history.
export const comparisonAllowed = () => process.env.STRAVA_COMPARISON_AGREEMENT === 'approved';
export const logDays = 120;
const base = 'https://www.strava.com';
const tokens = z.object({ access_token: z.string(), refresh_token: z.string(), expires_at: z.number() });
type Tokens = z.infer<typeof tokens>;
const run = z.object({
  id: z.number().int().positive(),
  distance: z.number().nonnegative(),
  moving_time: z.number().int().nonnegative(),
  start_date: z.iso.datetime(),
  sport_type: z.string(),
  name: z.string().nullish(),
  elapsed_time: z.number().int().nonnegative().nullish(),
  total_elevation_gain: z.number().nullish(),
  visibility: z.string().nullish(),
  private: z.boolean().nullish(),
  map: z.object({ summary_polyline: z.string().nullish() }).nullish(),
  device_name: z.string().nullish(),
  workout_type: z.number().nullish(),
});
function config() {
  const { STRAVA_CLIENT_ID: client_id, STRAVA_CLIENT_SECRET: client_secret, STRAVA_TOKEN_KEY } = process.env;
  const key = Buffer.from(STRAVA_TOKEN_KEY || '', 'base64');
  if (!client_id || !client_secret || key.length !== 32)
    throw new Problem('Strava is not configured. You can log runs manually.', 503);
  return { client_id, client_secret, key };
}
export function stravaAccount(id: string | number) {
  return createHmac('sha256', config().key).update(String(id)).digest('hex');
}
export function seal(uid: number, value: Tokens) {
  return encrypt(config().key, uid, JSON.stringify(value));
}
function open(uid: number, encrypted: string) {
  return tokens.parse(JSON.parse(decrypt(config().key, uid, encrypted)));
}
class ProviderError extends Error {
  constructor(
    public status: number,
    public headers: Headers,
  ) {
    super();
  }
}
async function api(path: string, options: RequestInit) {
  const r = await fetch(base + path, { ...options, signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new ProviderError(r.status, r.headers);
  return r.json();
}
function exchange(grant: Record<string, string>) {
  const { client_id, client_secret } = config();
  return api('/oauth/token', {
    method: 'POST',
    body: new URLSearchParams({ client_id, client_secret, ...grant }),
  });
}
async function refresh(db: DB, uid: number, encrypted: string) {
  let t = open(uid, encrypted);
  if (t.expires_at < Date.now() / 1000 + 300) {
    t = tokens.parse(await exchange({ grant_type: 'refresh_token', refresh_token: t.refresh_token }));
    await db.query('UPDATE connections SET credentials=$2 WHERE athlete=$1', [uid, seal(uid, t)]);
  }
  return t.access_token;
}
async function recent(access: string, zone: string, firstDay: string, includeOther: boolean) {
  // Fetch a buffer for time zones east of UTC, then trim by athlete-local date.
  const after = String(Date.parse(firstDay) / 1000 - 86400);
  const all: (z.infer<typeof run> & { day: string })[] = [];
  for (let page = 1; page <= 50; page++) {
    const batch = z
      .array(run)
      .parse(
        await api(
          '/api/v3/athlete/activities?' + new URLSearchParams({ after, page: String(page), per_page: '100' }),
          { headers: { Authorization: 'Bearer ' + access } },
        ),
      );
    if (!batch.length) return all;
    for (const activity of batch) {
      const isRun = ['Run', 'TrailRun', 'VirtualRun'].includes(activity.sport_type);
      if (!isRun && (!includeOther || activity.visibility !== 'everyone')) continue;
      const day = today(zone, new Date(activity.start_date));
      if (day >= firstDay && !activity.private && activity.visibility !== 'only_me')
        all.push({ ...activity, day });
    }
  }
  throw new Problem('Too many pages');
}
export async function sync(uid: number, manual = false, trackerDays?: number) {
  const { runs_only } = trackerConfig();
  return transaction(async (db) => {
    const [c] = await rows(
      `SELECT c.*,a.zone,(SELECT max(cooldown) FROM tracker_sync_log) AS cooldown
       FROM connections c JOIN athletes a ON a.id=c.athlete WHERE athlete=$1 AND (retry_at<=now() OR ($2 AND c.problem IS NULL)) FOR UPDATE OF c SKIP LOCKED`,
      [uid, manual || !!trackerDays],
      db,
    );
    if (!c) return;
    if (c.cooldown && c.cooldown > new Date()) return 'limited';
    const firstDay = add(today(c.zone), 1 - (trackerDays ?? logDays));
    let runs;
    try {
      const access = await refresh(db, uid, c.credentials);
      runs = await recent(access, c.zone, firstDay, !runs_only);
    } catch (e) {
      const status = e instanceof ProviderError ? e.status : 0;
      if ([400, 401, 403].includes(status)) {
        await db.query('DELETE FROM connections WHERE athlete=$1', [uid]);
        return 'revoked';
      }
      const limited = status === 429;
      if (limited && e instanceof ProviderError)
        await db.query(`INSERT INTO tracker_sync_log(kind,cooldown) VALUES('quota',$1)`, [
          rateLimitReset(e.headers),
        ]);
      await db.query(
        `UPDATE connections SET problem=$2,retry_at=now()+interval '15 minutes' WHERE athlete=$1`,
        [
          uid,
          limited
            ? 'Strava rate limit reached. Automatic retry after cooldown.'
            : 'Sync failed. Retrying in 15 minutes. Check your connection if this continues.',
        ],
      );
      return limited ? 'limited' : 'failed';
    }
    await db.query(
      'DELETE FROM strava_cache WHERE athlete=$1 AND (expires<=now() OR (($3::date IS NULL OR day >= $3) AND NOT (external_id=ANY($2::text[]))))',
      [uid, runs.map((r) => String(r.id)), trackerDays ? firstDay : null],
    );
    for (const r of runs) {
      const visible = r.visibility === 'everyone' && r.private !== true;
      await db.query(
        `INSERT INTO strava_cache(
          athlete, external_id, day, meters, seconds, sport, device, kind, title, started_at,
          elapsed, elevation, public_activity, route, distance_meters, elevation_gain_meters
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
        ON CONFLICT (athlete, external_id) DO UPDATE SET
          day=$3, meters=$4, seconds=$5, sport=$6, device=$7, kind=$8, title=$9, started_at=$10,
          elapsed=$11, elevation=$12, public_activity=$13, route=$14, distance_meters=$15,
          elevation_gain_meters=$16, expires=DEFAULT`,
        [
          uid,
          r.id,
          r.day,
          Math.round(r.distance),
          r.moving_time,
          r.sport_type,
          r.device_name,
          r.workout_type === 1 ? 'race' : r.workout_type === 2 ? 'long' : 'run',
          visible ? r.name?.trim().slice(0, 160) || null : null,
          r.start_date,
          r.elapsed_time,
          r.total_elevation_gain == null ? null : Math.round(r.total_elevation_gain),
          visible,
          visible && (r.map?.summary_polyline?.length ?? 0) <= 30000 ? r.map?.summary_polyline || null : null,
          visible ? r.distance : null,
          visible ? r.total_elevation_gain : null,
        ],
      );
    }
    if (trackerDays) {
      // A partial sync never resets a private-log error or its full refresh timer.
      if (!manual) await db.query('UPDATE connections SET last_check=now() WHERE athlete=$1', [uid]);
      return 'synced';
    }
    await db.query(
      "UPDATE connections SET synced=now(),last_check=now(),problem=null,retry_at=now()+interval '6 hours' WHERE athlete=$1",
      [uid],
    );
    return 'synced';
  });
}
export async function runWorker() {
  await transaction(async (db) => {
    await db.query('DELETE FROM strava_cache WHERE expires<=now()');
  });
  for (const c of await rows(
    'SELECT athlete FROM connections WHERE retry_at<=now() ORDER BY retry_at LIMIT 50',
  )) {
    try {
      if ((await sync(c.athlete)) === 'limited') break;
    } catch {
      console.error('Sync deferred');
    }
  }
}
export const strava = Router();
strava.post('/strava/connect', (req, res) => {
  const { client_id } = config(),
    state = token();
  req.session.strava = {
    uid: req.session.uid!,
    state,
    comparison: comparisonAllowed() && req.body.comparison === 'yes',
    fromCoach: req.body.from === 'coach',
    until: Date.now() + 600000,
  };
  res.redirect(
    303,
    base +
      '/oauth/authorize?' +
      new URLSearchParams({
        client_id,
        state,
        scope: 'activity:read',
        response_type: 'code',
        redirect_uri: origin + '/strava/callback',
      }),
  );
});
strava.get('/strava/callback', async (req, res) => {
  const s = req.session.strava,
    uid = req.session.uid!;
  delete req.session.strava;
  if (
    !s ||
    s.until < Date.now() ||
    s.uid !== uid ||
    req.query.state !== s.state ||
    typeof req.query.code !== 'string' ||
    !String(req.query.scope).split(/[, ]/).includes('activity:read')
  )
    throw new Problem('Reconnect with activity read access.', 403);
  const grant = await exchange({ grant_type: 'authorization_code', code: req.query.code }).catch(() => {
    throw new Problem('Strava authorization failed. Try connecting again.');
  });
  const data = tokens.extend({ athlete: z.object({ id: z.number().int() }) }).parse(grant);
  const account = stravaAccount(data.athlete.id);
  const credentials = seal(uid, tokens.parse(data));
  const comparison = s.comparison && comparisonAllowed();
  await transaction(async (db) => {
    // Only the Strava identity returned by OAuth can claim a tracker profile.
    // Display names are neither unique nor proof of ownership.
    await db.query('SELECT id FROM athletes WHERE id=$1 FOR UPDATE', [uid]);
    const [imported] = await rows(
      `SELECT c.athlete FROM connections c JOIN athletes a ON a.id=c.athlete
       WHERE c.account=$1 AND c.imported_at IS NOT NULL AND a.google_sub IS NULL
       FOR UPDATE OF c,a`,
      [account],
      db,
    );
    if (imported && !(await rows('SELECT 1 FROM connections WHERE athlete=$1', [uid], db)).length) {
      await db.query(
        `UPDATE connections SET athlete=$1,credentials=$2,comparison=$3,problem=NULL,retry_at=now()
         WHERE athlete=$4`,
        [uid, credentials, comparison, imported.athlete],
      );
      await db.query('UPDATE tracker_deliveries SET athlete=$1 WHERE athlete=$2', [uid, imported.athlete]);
      await db.query('DELETE FROM athletes WHERE id=$1 AND google_sub IS NULL', [imported.athlete]);
      return;
    }
    const inserted = await db.query(
      'INSERT INTO connections(athlete,account,credentials,comparison) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',
      [uid, account, credentials, comparison],
    );
    if (!inserted.rowCount) throw new Problem('Account already connected. Disconnect before switching.', 409);
  });
  const result = await sync(uid);
  res.redirect(
    303,
    result === 'revoked' ? '/activities?removed=1' : s.fromCoach ? '/coach' : '/activities#recent-runs',
  );
});
strava.post('/strava/comparison', async (req, res) => {
  const enabled = z.enum(['yes', 'no']).parse(req.body.comparison) === 'yes';
  if (enabled && !comparisonAllowed()) throw new Problem('Comparison unavailable', 403);
  const updated = await rows(
    `UPDATE connections SET comparison=$2,
    coaching_scope=CASE WHEN comparison<>$2 THEN gen_random_uuid() ELSE coaching_scope END
    WHERE athlete=$1 RETURNING athlete`,
    [req.session.uid, enabled],
  );
  if (!updated.length) throw new Problem('Connect to Strava first.', 404);
  res.redirect(303, req.body.from === 'coach' ? '/coach' : '/activities#recent-runs');
});
strava.post('/strava/sync', async (req, res) => {
  const result = await sync(req.session.uid!, true);
  res.redirect(303, result === 'revoked' ? '/activities?removed=1' : '/activities#recent-runs');
});
strava.post('/strava/disconnect', async (req, res) => {
  const uid = req.session.uid!;
  const revoked = await transaction(async (db) => {
    const [c] = await rows('SELECT credentials FROM connections WHERE athlete=$1 FOR UPDATE', [uid], db);
    let success = true;
    if (c)
      try {
        const access = await refresh(db, uid, c.credentials);
        await api('/oauth/deauthorize', {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + access },
          body: new URLSearchParams({ access_token: access }),
        });
      } catch {
        success = false;
      }
    await db.query('DELETE FROM connections WHERE athlete=$1', [uid]);
    return success;
  });
  res.redirect(303, '/activities?removed=' + (revoked ? '1' : 'local'));
});
