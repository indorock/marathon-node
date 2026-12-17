import { createCipheriv, createDecipheriv, randomBytes, createHmac } from 'node:crypto';
import { z } from 'zod';
import { rows, transaction, type DB } from '../db/pg';
import { Problem, origin, token } from './auth';
import { add, today } from './plan';
import { Router } from 'express';

declare module 'express-session' {
  interface SessionData {
    strava?: { state: string; uid: number; until: number; comparison: boolean };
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
  moving_time: z.number().int(),
  start_date: z.iso.datetime(),
  sport_type: z.string(),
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
function seal(uid: number, value: Tokens) {
  const iv = randomBytes(12),
    cipher = createCipheriv('aes-256-gcm', config().key, iv);
  cipher.setAAD(Buffer.from(String(uid)));
  return Buffer.concat([
    iv,
    cipher.update(JSON.stringify(value)),
    cipher.final(),
    cipher.getAuthTag(),
  ]).toString('base64');
}
function open(uid: number, encrypted: string) {
  const buf = Buffer.from(encrypted, 'base64'),
    cipher = createDecipheriv('aes-256-gcm', config().key, buf.subarray(0, 12));
  cipher.setAAD(Buffer.from(String(uid)));
  cipher.setAuthTag(buf.subarray(-16));
  return tokens.parse(
    JSON.parse(Buffer.concat([cipher.update(buf.subarray(12, -16)), cipher.final()]).toString()),
  );
}
class ProviderError extends Error {
  constructor(public status: number) {
    super();
  }
}
async function api(path: string, options: RequestInit) {
  const r = await fetch(base + path, { ...options, signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new ProviderError(r.status);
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
async function recent(access: string, zone: string) {
  const firstDay = add(today(zone), 1 - logDays);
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
      if (!['Run', 'TrailRun', 'VirtualRun'].includes(activity.sport_type)) continue;
      const day = today(zone, new Date(activity.start_date));
      if (day >= firstDay) all.push({ ...activity, day });
    }
  }
  throw new Problem('Too many pages');
}
export async function sync(uid: number, manual = false) {
  return transaction(async (db) => {
    const [c] = await rows(
      `SELECT c.*,zone FROM connections c JOIN athletes a ON a.id=c.athlete WHERE athlete=$1 AND (retry_at<=now() OR ($2 AND problem IS NULL)) FOR UPDATE OF c SKIP LOCKED`,
      [uid, manual],
      db,
    );
    if (!c) return;
    let runs;
    try {
      const access = await refresh(db, uid, c.credentials);
      runs = await recent(access, c.zone);
    } catch (e) {
      const status = e instanceof ProviderError ? e.status : 0;
      if ([400, 401, 403].includes(status)) {
        await db.query('DELETE FROM connections WHERE athlete=$1', [uid]);
        return 'revoked';
      }
      const limited = status === 429;
      await db.query(
        `UPDATE connections SET problem=$2,retry_at=now()+interval '15 minutes' WHERE athlete=$1`,
        [
          uid,
          limited
            ? 'Strava rate limit reached. Automatic retry in 15 minutes.'
            : 'Sync failed. Retrying in 15 minutes. Check your connection if this continues.',
        ],
      );
      return 'failed';
    }
    await db.query(
      'DELETE FROM strava_cache WHERE athlete=$1 AND (expires<=now() OR NOT (external_id=ANY($2::text[])))',
      [uid, runs.map((r) => String(r.id))],
    );
    for (const r of runs)
      await db.query(
        `INSERT INTO strava_cache(athlete,external_id,day,meters,seconds,sport,device,kind) VALUES($1,$2,$3,$4,$5,$6,$7,$8)
 ON CONFLICT(athlete,external_id) DO UPDATE SET
 (day,meters,seconds,sport,device,expires,kind)=(excluded.day,excluded.meters,excluded.seconds,excluded.sport,excluded.device,excluded.expires,excluded.kind)`,
        [
          uid,
          r.id,
          r.day,
          Math.round(r.distance),
          r.moving_time,
          r.sport_type,
          r.device_name,
          r.workout_type === 1 ? 'race' : r.workout_type === 2 ? 'long' : 'run',
        ],
      );
    await db.query(
      "UPDATE connections SET synced=now(),problem=null,retry_at=now()+interval '6 hours' WHERE athlete=$1",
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
      await sync(c.athlete);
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
  const account = createHmac('sha256', config().key).update(String(data.athlete.id)).digest('hex');
  const inserted = await rows(
    'INSERT INTO connections(athlete,account,credentials,comparison) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING athlete',
    [uid, account, seal(uid, tokens.parse(data)), s.comparison && comparisonAllowed()],
  );
  if (!inserted.length) throw new Problem('Account already connected. Disconnect before switching.', 409);
  const result = await sync(uid);
  res.redirect(303, result === 'revoked' ? '/activities?removed=1' : '/activities#recent-runs');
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
  res.redirect(303, '/activities#recent-runs');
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
