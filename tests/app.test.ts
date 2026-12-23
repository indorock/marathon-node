import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import sharp from 'sharp';
import { testDatabase } from './database';
const { rows, pool, migrate, finish } = await testDatabase();
const { seed } = await import('../db/templates');
const { createApp } = await import('../server');
const app = createApp({
  url: (state) => '/mock/' + state,
  verify: async (code) => ({ sub: code, name: code }),
});
const a = request.agent(app),
  b = request.agent(app);
type Agent = typeof a;
async function post(agent: Agent, path: string, data: Record<string, unknown> = {}, status = 303) {
  const page = await agent.get('/login');
  return agent
    .post(path)
    .type('form')
    .send({ ...data, _csrf: page.text.match(/name="_csrf" value="([^"]+)"/)![1] })
    .expect(status);
}
async function login(agent: Agent, code: string) {
  await agent.get('/join').query({ token: process.env.INVITE_TOKEN }).expect(200);
  const result = await post(agent, '/auth/google', { joining: 'yes' });
  const state = result.headers.location.split('/').pop();
  return agent.get('/auth/google/callback').query({ state, code }).expect(303);
}
before(async () => {
  await migrate();
  await migrate();

  await seed();
});
after(async () => {
  await finish();
});
test('public link previews use the configured origin and a publicly accessible image', async () => {
  const origin = new URL(process.env.APP_URL || 'http://localhost:4000').origin;
  const page = await request(app).get('/').redirects(1).expect(200);
  assert.match(page.text, /<meta name="description" content="[^"]+"/);
  assert.match(page.text, /<meta property="og:title" content="Stride/);
  assert.ok(page.text.includes(`<meta property="og:url" content="${origin}/">`));
  assert.match(page.text, /<meta name="twitter:card" content="summary_large_image">/);
  const image = new URL(page.text.match(/<meta property="og:image" content="([^"]+)"/)![1]);
  assert.equal(image.origin, origin);
  assert.ok(page.text.includes(`<meta name="twitter:image" content="${image.href}">`));
  const response = await request(app).get(image.pathname).expect(200).expect('Content-Type', 'image/png');
  const { width, height } = await sharp(response.body).metadata();
  assert.deepEqual([width, height], [1200, 630]);

  const privacy = await request(app).get('/privacy?ref=example').expect(200);
  assert.ok(privacy.text.includes(`<meta property="og:url" content="${origin}/privacy">`));
  assert.match(privacy.text, /<meta property="og:title" content="Privacy and support · Stride">/);
});
test('new templates still render while the previous server is running', async () => {
  const previous = createApp();
  delete previous.locals.siteOrigin;
  await request(previous).get('/login').expect(200).expect(/Continue with Google/);
  await request(previous).get('/privacy').expect(200).expect(/Privacy and support/);
  await request(previous).get('/join').expect(403).expect(/This invitation is invalid/);
});
test('sessions, CSRF, account isolation and logout', async () => {
  await a.post('/auth/google').expect(403);
  await a.get('/auth/google/callback?state=bad&code=x').expect(403);
  const cookie = (await login(a, 'Alex')).headers['set-cookie'][0].split(';')[0];
  await login(b, 'Bo');
  await pool.query(`INSERT INTO races(name,day,distance) VALUES('East','2031-02-02',42195),('West','2032-03-03',42195);
 INSERT INTO goals(athlete,race,target,template) VALUES(1,1,14500,'steady-42195'),(2,2,16200,'steady-42195')`);
  await a.get('/?raceday=1-2-2025').expect(/East/);
  await b.get('/').expect(/West/);
  await b.get('/goals/1').expect(404);
  await post(a, '/logout');
  await request(app).get('/').set('Cookie', cookie).expect(303);
  await login(a, 'Alex');
  await a.get('/').expect(/East/);
  assert.equal((await rows('SELECT id FROM athletes')).length, 2);
});
test('only an invitation from the same session can create an account, and rotation revokes it', async (t) => {
  const agent = request.agent(app);
  const original = process.env.INVITE_TOKEN!;
  t.after(() => {
    process.env.INVITE_TOKEN = original;
  });
  async function callback(agent: Agent, location: string, code: string, status: number) {
    await agent
      .get('/auth/google/callback')
      .query({ state: location.split('/').pop(), code })
      .expect(status);
  }
  await agent.get('/join').expect(403);
  await agent.get('/join?token=wrong').expect(403);
  await agent
    .get('/join')
    .query({ token: [original, original] })
    .expect(403);
  await post(agent, '/auth/google', { joining: 'yes', token: original }, 403);
  const direct = await post(agent, '/auth/google');
  await callback(agent, direct.headers.location, 'Not invited', 403);
  const page = await agent.get('/join').query({ token: original }).expect(200);
  assert.ok(!page.text.includes(original));
  await post(request.agent(app), '/auth/google', { joining: 'yes' }, 403);
  const started = await post(agent, '/auth/google', { joining: 'yes' });
  assert.ok(!started.headers.location.includes(original));
  process.env.INVITE_TOKEN = 'changed';
  await callback(agent, started.headers.location, 'Revoked', 403);
  delete process.env.INVITE_TOKEN;
  await agent.get('/join?token=').expect(403);
  await agent.get('/join').query({ token: original }).expect(403);
  const noToken = await post(agent, '/auth/google');
  await callback(agent, noToken.headers.location, 'No token', 403);
  const returning = await post(agent, '/auth/google');
  await callback(agent, returning.headers.location, 'Alex', 303);
  await agent.get('/').expect(/East/);
  assert.equal((await rows('SELECT id FROM athletes')).length, 2);
});
const { today, add, buildPlan, measures, active, schedule } = await import('../lib/plan');
const now = today('UTC');
const data = {
  display: 'A <Runner>',
  zone: 'UTC',
  units: 'km',
  weekly: '32',
  available: ['1', '2', '3', '4', '5', '6', '0'],
  name: 'Berlin Marathon',
  day: add(now, 60),
  km: '42.195',
  city: 'Berlin',
  target: '04:00:00',
  template: 'steady-42195',
};
async function onboard(agent: Agent, values: Record<string, unknown>) {
  const result = await post(agent, '/preview', { ...data, ...values }, 200);
  await post(agent, '/goals', { preview: result.text.match(/name="preview" value="([^"]+)"/)![1] });
}
test('scheduling uses calendar dates, unknown values and late starts', async () => {
  assert.equal(today('America/New_York', new Date('2027-03-14T03:00Z')), '2027-03-13');
  assert.equal(add('2027-03-28', 1), '2027-03-29');
  assert.equal(measures('5 x 2K intervals').meters, null);
  assert.equal(measures('6.5K easy').meters, 6500);
  assert.equal(measures('12K to 15K').meters, null);
  assert.equal(measures('35 min easy').seconds, 2100);
  const [t] = await rows<import('../db/templates').Template>(
    "SELECT * FROM templates WHERE name='steady-42195'",
  );
  const w = buildPlan(t, '2027-04-03', 42195, '2027-03-27');
  assert.equal(w.length, 8);
  assert.equal(w.at(-1)?.day, '2027-04-03');
  assert.equal(w.at(-1)?.meters, 42195);
});
test('race wordmark and countdown respect the event and date', async () => {
  const { isBerlinMarathon, remaining } = await import('../lib/dashboard');
  const berlin = { name: '53. BMW BERLIN-MARATHON', distance: 42195 };
  assert.ok(isBerlinMarathon(berlin));
  assert.ok(isBerlinMarathon({ ...berlin, name: 'Berlin Marathon 2027' }));
  assert.equal(isBerlinMarathon({ ...berlin, distance: 21098 }), false);
  assert.equal(isBerlinMarathon({ ...berlin, name: 'Berlin Marathon Relay' }), false);
  assert.equal(isBerlinMarathon({ ...berlin, name: 'London Marathon' }), false);
  assert.deepEqual(remaining(8), ['1 week', '1 day']);
  assert.deepEqual(remaining(14), ['2 weeks']);
  assert.deepEqual(remaining(1), ['1 day']);
  assert.deepEqual(remaining(0), ['Race day']);
  assert.deepEqual(remaining(-1), ['Race date passed']);
});
test('training weeks keep the race weekday, partial weeks and original numbering', async () => {
  const { trainingWeeks } = await import('../lib/dashboard');
  const race = '2027-04-03';
  const sessions = buildPlan(
    (await rows<import('../db/templates').Template>("SELECT * FROM templates WHERE name='steady-42195'"))[0],
    race,
    42195,
    '2027-03-27',
  );
  const workouts = sessions.map((s, id) => ({ ...s, baseline: s, id, goal: 1, status: 'planned' }));
  const first = trainingWeeks(race, '2027-03-27', workouts, 16, 'invalid');
  assert.equal(first.week.entries.length, 1);
  assert.equal(first.week.number, 15);
  assert.equal(first.week.meters, 14000);
  const last = trainingWeeks(race, '2027-03-27', workouts, 16, '2027-03-28');
  assert.equal(last.week.number, 16);
  assert.equal(last.week.end, race);
  assert.equal(last.week.entries.length, 7);
  assert.equal(last.current, 0);
  assert.equal(trainingWeeks(race, '2027-04-04', workouts, 16, undefined).index, 1);
  assert.equal(trainingWeeks(race, '2027-02-01', workouts, 16, undefined).index, 0);
  assert.equal(trainingWeeks(race, '2027-02-01', workouts.slice(-1), 0, undefined).week.number, null);
});
test('manual onboarding, edits, switching and preservation of history', async () => {
  await a.get('/settings?new=1').expect(200);
  await post(b, '/preview', { ...data, goal: 1 }, 404);
  await onboard(a, {});
  await a.get('/settings').expect(/A &lt;Runner&gt;/);
  await a.get('/').expect(/60 days to go/);
  await a.get('/calendar').expect(/Race day/);
  const g = await active(1),
    [w] = await schedule(1, g.id);
  const edit = { day: now, description: 'Easy', kind: 'easy', meters: 5000, seconds: 1800, status: 'done' };
  await post(b, '/workout/' + w.id, edit, 404);
  await post(a, '/workout/' + w.id, edit);
  await onboard(a, { name: 'Riverside', km: '7', template: '' });
  await a
    .get('/')
    .expect(/Race only/)
    .expect(/Riverside/)
    .expect((res) => assert.doesNotMatch(res.text, /berlin-mark/));
  await a.get('/goals/' + g.id).expect(/Easy · done/);
  await onboard(a, { goal: g.id });
  await a.get('/calendar').expect(/Easy · done/);
  await onboard(b, { name: 'BMW Berlin Marathon', display: 'Bo', target: '03:12:00' });
  await b.get('/').expect(/03:12:00/);
  await a.get('/').expect(/04:00:00/);
});
const { overview, match } = await import('../lib/progress');
test('manual runs, idempotent CSV, duplicate reconciliation and split totals', async () => {
  const g = await active(1),
    [w] = await schedule(1, g.id);
  const run = { day: now, meters: 5000, seconds: 1800, kind: 'easy', effort: 4 };
  assert.equal(match(run, [w], []).workout, w.id);
  assert.equal(match({ ...run, kind: 'race' }, [w], []).workout, null);
  await post(a, '/activities', run);
  const csv = 'id,day,meters,seconds,kind,effort\nwatch-1,' + now + ',5000,1800,easy,4';
  await post(a, '/activities', { csv });
  await post(a, '/activities', { csv });
  const o = await overview(1, now, g);
  assert.equal(o.log.length, 2);
  assert.equal(o.stats[0].meters, 5000);
  await a.get('/activities').expect(/Excluded/);
  const split = { ...run, meters: 2500, seconds: 900, workout: w.id, action: 'save' };
  for (const r of o.log) await post(a, '/activities/' + r.id, split);
  await post(b, '/activities/' + o.log[0].id, split, 404);
  const s = (await overview(1, now, g)).stats[0];
  assert.equal(s.meters, 5000);
  assert.equal(s.done.length, 1);
  assert.equal(s.duration, 1800);
});
test('Strava state, encrypted refresh, duplicates, edits, rate limits, deletions and revocation', async (t) => {
  Object.assign(process.env, {
    STRAVA_CLIENT_ID: 'test',
    STRAVA_CLIENT_SECRET: 'fixture',
    STRAVA_TOKEN_KEY: Buffer.alloc(32, 7).toString('base64'),
  });
  let distance = 6200,
    status = 200,
    deleted = false,
    refreshed = false;
  t.mock.method(globalThis, 'fetch', async (url: string, opts: RequestInit) => {
    if (url.endsWith('/oauth/token')) {
      refreshed = String(opts.body).includes('grant_type=refresh_token');
      return Response.json({
        athlete: { id: 123 },
        access_token: 'secret-bearer',
        refresh_token: 'secret-refresh',
        expires_at: refreshed ? Date.now() / 1000 + 3600 : 1,
      });
    }
    if (url.endsWith('deauthorize')) return Response.json({});
    if (status !== 200) return new Response('', { status });
    const run = {
      id: 123,
      distance,
      moving_time: 1900,
      start_date: new Date().toISOString(),
      sport_type: 'Run',
    };
    return Response.json(deleted || !url.includes('page=1&') ? [] : [run, run]);
  });
  const connect = await post(a, '/strava/connect');
  const state = new URL(connect.headers.location).searchParams.get('state');
  const query = { state, code: 'abc', scope: 'activity:read' };
  await b.get('/strava/callback').query(query).expect(403);
  await a.get('/strava/callback').query(query).expect(303);
  assert.ok(refreshed);
  assert.ok(!(await rows('SELECT credentials FROM connections'))[0].credentials.includes('secret'));
  await post(a, '/strava/sync');
  assert.equal((await rows('SELECT * FROM strava_cache')).length, 1);
  await b.get('/activities').expect((r) => assert.ok(!r.text.includes('View on Strava')));
  distance = 7100;
  await post(a, '/strava/sync');
  await a.get('/activities').expect(/7.1 km/);
  status = 429;
  await post(a, '/strava/sync');
  await a.get('/activities').expect(/rate limit/);
  const gap = await overview(1, now, await active(1));
  assert.equal(gap.gap, true);
  assert.equal(gap.stats[0].missed.length, 0);
  const { runWorker } = await import('../lib/strava');
  status = 200;
  deleted = true;
  await runWorker();
  assert.equal((await rows('SELECT * FROM strava_cache')).length, 1);
  await pool.query("DELETE FROM tracker_sync_log WHERE kind='quota'; UPDATE connections SET retry_at=now()");

  await runWorker();
  assert.equal((await rows('SELECT * FROM strava_cache')).length, 0);
  await post(a, '/strava/disconnect');
  assert.equal((await rows('SELECT * FROM connections')).length, 0);
});
async function enableChat(agent: Agent) {
  const page = await agent.get('/coach').expect(200);
  const choice = page.text.match(/name="choice" value="([a-f0-9]{64})"/)?.[1];
  assert.ok(choice);
  await post(agent, '/coach/consent', { choice });
  const enabled = await agent.get('/coach').expect(/AI replies · On/);
  const token = enabled.text.match(/name="chatContext" value="([^"]+)"/)?.[1];
  assert.equal(token, choice);
  return choice;
}
const { feasibility } = await import('../lib/coach');
test('goal evidence excludes easy runs, detects implausible targets', async () => {
  const g = await active(1);
  const r = { ...(await overview(1, now, g)).log[0], meters: 21098, seconds: 9600 };
  assert.match(feasibility(g, [r], now), /not enough/);
  assert.match(feasibility(g, [{ ...r, kind: 'race' }], now), /unlikely/);
  assert.match(feasibility(g, [{ ...r, kind: 'benchmark', seconds: 5400 }], now), /plausible/);
});
test('coach dialogue, decline, edit, stale changes, safety and exactly-once acceptance', async () => {
  const g = await active(1),
    plan = await schedule(1, g.id);
  const w = plan[1];
  const edit = {
    day: add(now, 1),
    kind: 'intervals',
    meters: 8000,
    seconds: 2400,
    description: 'Tomorrow intervals',
    status: 'planned',
  };
  await post(a, '/workout/' + w.id, edit);
  await post(a, '/coach', { question: 'Why am I behind?' });
  await a.get('/coach').expect(/scheduled runs completed/);
  const check = { check: 1, fatigue: 6, soreness: 1, effort: 6, minutes: 0 };
  await post(a, '/coach', { ...check, question: 'Move tomorrow’s intervals' });
  const pending = async () => (await rows("SELECT * FROM proposals WHERE athlete=1 AND state='pending'"))[0];
  const proposal = await pending();
  assert.equal(proposal.workout, w.id);
  assert.ok(proposal.replacement.day > w.day);
  await post(a, '/coach', { question: 'Why?' });
  await a
    .get('/coach')
    .expect(/Weekly distance/)
    .expect(/This changes/);
  await post(b, '/proposal/' + proposal.id, { action: 'accept' }, 409);
  await post(a, '/proposal/' + proposal.id, { action: 'decline' });
  assert.equal((await active(1)).version, g.version + 1);
  await post(a, '/coach', { question: 'Shorter please' });
  const stale = await pending();
  await post(a, '/workout/' + w.id, edit);
  await post(a, '/proposal/' + stale.id, { action: 'accept' }, 409);
  await post(a, '/coach', { question: 'I am injured' });
  await a.get('/coach').expect(/Pause running/);
  assert.equal((await pending()).replacement.kind, 'rest');
  await post(a, '/proposal/' + (await pending()).id, { action: 'edit', ...edit }, 400);
  const [report] = await rows('SELECT id FROM checkins ORDER BY id DESC');
  await post(a, '/coach', { ...check, correct: report.id, question: 'Easier run' });
  await post(a, '/proposal/' + (await pending()).id, {
    action: 'edit',
    ...edit,
    description: 'Gentle jog',
    meters: 4000,
    kind: 'easy',
  });
  const url = '/proposal/' + (await pending()).id;
  await post(a, url, { action: 'accept' });
  await post(a, url, { action: 'accept' }, 409);
  await a.get('/calendar').expect(/Gentle jog/);
  assert.equal(
    (await rows("SELECT * FROM revisions WHERE workout=$1 AND reason LIKE 'Edited by athlete%'", [w.id]))
      .length,
    1,
  );
});
test('reciprocal private discovery, controlled publication, pagination, removal and revocation', async () => {
  const x = (await active(1)).id,
    y = (await active(2)).id;
  const one = { goal: x, other: y },
    two = { goal: y, other: x };
  const visible = { action: 'visibility', discover: 'yes', sharing: 'yes' };
  const update = { ...two, action: 'publish', milestone: 'Started tapering' };
  await post(b, '/community', update, 403);
  await post(a, '/community', { ...one, ...visible });
  await a.get('/community').expect((r) => assert.doesNotMatch(r.text, /All runners|#members|Shared races/));
  await post(b, '/community', { ...two, ...visible });
  await a.get('/community').expect(/BMW Berlin/);
  await b.get('/community').expect(/A &lt;Runner&gt;/);
  await post(a, '/community', { ...one, action: 'dismiss' });
  await a.get('/community').expect(/Dismissed/);
  await post(b, '/community', update);
  await a.get('/').expect(/No updates yet/);
  await post(a, '/community', { ...one, action: 'follow' });
  await post(b, '/community', { ...update, milestone: 'private medical info' }, 400);
  for (let i = 0; i < 10; i++)
    await post(b, '/community', { ...update, milestone: 'Completed a training week' });
  await a
    .get('/')
    .expect(/Older updates/)
    .expect((r) => assert.ok(!r.text.includes('Started tapering')));
  await a.get('/?before=2').expect(/Started tapering/);
  await post(a, '/community', { ...one, action: 'unfollow' });
  await a.get('/').expect(/No updates yet/);
  await post(a, '/community', { ...one, action: 'follow' });
  await post(b, '/community', { ...two, action: 'visibility', discover: 'yes' });
  await a.get('/').expect(/No updates yet/);
  await post(b, '/community', { ...two, ...visible });
  await a.get('/').expect(/Completed a training week/);
  await post(b, '/community', { ...two, action: 'remove' });
  await a.get('/').expect(/No updates yet/);
  await post(a, '/community', { ...one, action: 'follow' }, 403);
  await post(a, '/community', { ...two, ...visible }, 409);
});
test('separate Strava permissions and athlete consent gate transient matches and duplicate review', async (t) => {
  const g = await active(1);
  const connect = await post(a, '/strava/connect', { comparison: 'yes' });
  const state = new URL(connect.headers.location).searchParams.get('state');
  const query = { state, code: 'abc', scope: 'activity:read' };
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.endsWith('/oauth/token'))
      return Response.json({
        athlete: { id: 123 },
        access_token: 'abc',
        refresh_token: 'def',
        expires_at: Date.now() / 1000 + 3600,
      });
    const run = {
      id: 123,
      distance: 2500,
      moving_time: 900,
      start_date: new Date().toISOString(),
      sport_type: 'Run',
    };
    return Response.json(url.includes('page=1&') ? [run, { ...run, id: 456, distance: 3100 }] : []);
  });
  await a.get('/strava/callback').query(query).expect(303);
  process.env.STRAVA_COMPARISON_AGREEMENT = 'approved';
  assert.equal((await overview(1, now, g)).stats[0].meters, 5000);
  await post(b, '/strava/comparison', { comparison: 'yes' }, 404);
  await post(a, '/strava/comparison', { comparison: 'yes' });
  const snapshot = await overview(1, now, g);
  assert.equal(snapshot.stats[0].meters, 8100);
  assert.ok(snapshot.log.some((x) => x.id < 0 && x.excluded));
  const imported = snapshot.log.find((x) => x.id < 0 && !x.excluded)!;
  await post(b, '/cached/' + -imported.id, { action: 'exclude' }, 404);
  await post(a, '/cached/' + -imported.id, { action: 'exclude' });
  await post(a, '/strava/sync');
  assert.equal((await overview(1, now, g)).stats[0].meters, 5000);
  await a.get('/activities').expect(/Turn off plan comparison/);
  await post(a, '/strava/comparison', { comparison: 'no' });
  const disabled = await overview(1, now, g);
  assert.equal(disabled.compare, false);
  assert.equal(disabled.log.length, 4);
  await post(a, '/strava/disconnect');
  delete process.env.STRAVA_COMPARISON_AGREEMENT;
  assert.equal((await overview(1, now, g)).log.length, 2);
});
test('Strava imports into the run log on connect and lets the athlete confirm a workout without analytics', async (t) => {
  const athlete = request.agent(app);
  await login(athlete, 'Import tester');
  await onboard(athlete, { display: 'Import tester' });
  const [{ id: uid }] = await rows("SELECT id FROM athletes WHERE google_sub='Import tester'");
  const goal = await active(uid);
  const [workout, future] = await schedule(uid, goal.id);
  await post(athlete, '/workout/' + workout.id, {
    day: now,
    description: 'Morning easy',
    kind: 'easy',
    meters: 6200,
    seconds: 1900,
    status: 'planned',
  });
  const connect = await post(athlete, '/strava/connect');
  const state = new URL(connect.headers.location).searchParams.get('state');
  const activity = {
    id: 7001,
    distance: 6200,
    moving_time: 1900,
    sport_type: 'TrailRun',
    start_date: new Date().toISOString(),
  };
  let removed = false;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.endsWith('/oauth/token'))
      return Response.json({
        athlete: { id: 998 },
        access_token: 'token',
        refresh_token: 'refresh',
        expires_at: Date.now() / 1000 + 3600,
      });
    if (url.endsWith('/oauth/deauthorize')) return Response.json({});
    const params = new URL(url).searchParams;
    assert.ok(Number(params.get('after')) < Date.parse(add(now, -119)) / 1000);
    if (removed) return Response.json([]);
    if (params.get('page') === '1')
      return Response.json([activity, { ...activity, id: 7002, sport_type: 'Ride' }]);
    if (params.get('page') === '2')
      return Response.json([
        { ...activity, id: 7003, sport_type: 'VirtualRun', start_date: add(now, -80) + 'T14:00:00Z' },
        { ...activity, id: 7004, start_date: add(now, -120) + 'T14:00:00Z' },
      ]);
    return Response.json([]);
  });
  await athlete.get('/strava/callback').query({ state, code: 'abc', scope: 'activity:read' }).expect(303);
  const imported = await overview(uid, now, goal);
  assert.deepEqual(
    imported.log.map((r) => r.source_id),
    ['7001', '7003'],
  );
  assert.equal(imported.trainingLog.length, 0);
  assert.equal(imported.stats[0].done.length, 0);
  const cache = -imported.log[0].id;
  await athlete
    .get('/activities')
    .expect(/Link and mark done/)
    .expect((r) => assert.equal(r.text.match(/View on Strava/g)?.length, 2));
  await athlete.get('/calendar').expect(/Strava · 6.2 km/);
  await athlete.get('/').expect(/Strava · 6.2 km/);
  await a.get('/activities').expect((r) => assert.doesNotMatch(r.text, /activities\/7001/));
  await post(athlete, '/strava/comparison', { comparison: 'yes' }, 403);
  const confirm = '/cached/' + cache + '/confirm';
  await post(a, confirm, { action: 'confirm', workout: workout.id }, 404);
  await post(athlete, confirm, { action: 'confirm', workout: future.id }, 404);
  await post(athlete, confirm, { action: 'confirm', workout: workout.id });
  await post(athlete, '/strava/sync');
  const linked = await overview(uid, now, goal);
  assert.equal(linked.log.length, 2);
  assert.equal(linked.log[0].workout, workout.id);
  assert.equal(linked.stats[0].done.length, 1);
  assert.equal(linked.stats[0].meters, 0);
  await athlete.get('/calendar').expect(/Morning easy · done/);
  await athlete
    .get('/')
    .expect(/Completed sessions for/)
    .expect(/1\/1 sessions/);
  await athlete.get('/coach').expect(/1 of 1 scheduled runs completed/);
  await post(athlete, confirm, { action: 'unlink' });
  assert.equal((await overview(uid, now, goal)).log[0].workout, null);
  removed = true;
  await post(athlete, '/strava/sync');
  assert.equal((await overview(uid, now, goal)).log.length, 0);
  await post(athlete, '/strava/disconnect');
  assert.equal((await schedule(uid, goal.id))[0].status, 'done');
});
test('authorised Strava mileage counts before linking and informs reviewable workout adjustments', async (t) => {
  process.env.STRAVA_COMPARISON_AGREEMENT = 'approved';
  t.after(() => {
    delete process.env.STRAVA_COMPARISON_AGREEMENT;
  });
  const runner = request.agent(app);
  await login(runner, 'Mileage');
  await onboard(runner, { display: 'Mileage' });
  const [{ id: uid }] = await rows("SELECT id FROM athletes WHERE google_sub='Mileage'");
  const goal = await active(uid);
  const [first, second] = await schedule(uid, goal.id);
  for (const [w, km] of [
    [first, 5],
    [second, 10],
  ] as const) {
    await post(runner, '/workout/' + w.id, {
      day: w.day,
      kind: 'easy',
      description: km + ' km easy run',
      meters: km * 1000,
      seconds: '',
      status: 'planned',
    });
  }
  await runner.get('/activities').expect(/Connect with Strava for training/);
  const connect = await post(runner, '/strava/connect', { comparison: 'yes' });
  const state = new URL(connect.headers.location).searchParams.get('state');
  const run = {
    id: 100,
    distance: 5000,
    moving_time: 1500,
    sport_type: 'Run',
    start_date: new Date().toISOString(),
  };
  const runs = [
    run,
    { ...run, id: 101, sport_type: 'VirtualRun' },
    { ...run, id: 102, sport_type: 'TrailRun', start_date: add(now, -7) + 'T12:00:00Z' },
  ];
  const unexpected: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    const dest = new URL(url);
    if (dest.host !== 'www.strava.com') unexpected.push(dest.host);
    if (dest.pathname === '/oauth/token')
      return Response.json({
        athlete: { id: 1100 },
        access_token: 'fixture',
        refresh_token: 'fixture',
        expires_at: Date.now() / 1000 + 3600,
      });
    return Response.json(dest.searchParams.get('page') === '1' ? runs : []);
  });
  await runner.get('/strava/callback').query({ state, code: 'token', scope: 'activity:read' }).expect(303);
  const snapshot = await overview(uid, now, goal);
  assert.equal(snapshot.stats[0].meters, 10000);
  assert.equal(snapshot.stats[0].seconds, 3000);
  assert.equal(snapshot.stats[0].done.length, 1);
  assert.equal(snapshot.stats[0].review.length, 1);
  assert.equal(snapshot.stats[1].meters, 5000);
  assert.equal(snapshot.stats[1].goalMeters, 0);
  await runner
    .get('/')
    .expect(/10 km logged/)
    .expect(/5 km logged/);
  await runner
    .get('/coach')
    .expect(/This week you logged 10 km/)
    .expect(/Strava runs count even without a workout link/);
  await post(runner, '/coach', { question: 'Review my mileage' });
  const [suggestion] = await rows("SELECT * FROM proposals WHERE athlete=$1 AND state='pending'", [uid]);
  assert.equal(suggestion.workout, second.id);
  assert.equal(suggestion.replacement.meters, 7000);
  assert.match(suggestion.reason, /10 km against 5 km/);
  assert.equal((await schedule(uid, goal.id))[1].meters, 10000);
  runs[1].distance = 4500;
  await post(runner, '/strava/sync');
  await post(runner, '/proposal/' + suggestion.id, { action: 'accept' }, 409);
  assert.equal((await overview(uid, now, goal)).stats[0].meters, 9500);
  await post(runner, '/coach', { question: 'Review my mileage' });
  const [fresh] = await rows("SELECT * FROM proposals WHERE athlete=$1 AND state='pending'", [uid]);
  await post(runner, '/proposal/' + fresh.id, { action: 'accept' });
  assert.equal((await schedule(uid, goal.id))[1].meters, 7000);
  runs[1].distance = 5000;
  await post(runner, '/strava/sync');
  await post(runner, '/activities', { day: now, meters: 5000, seconds: 1500, kind: 'easy' });
  assert.equal((await overview(uid, now, goal)).stats[0].meters, 10000);
  await post(runner, '/strava/disconnect');
  assert.equal((await overview(uid, now, goal)).stats[0].meters, 5000);
  assert.deepEqual(unexpected, []);
});
test('Coach shows log-only mileage, explains the gap, then reviews all authorised runs before the plan starts', async (t) => {
  const agent = request.agent(app);
  await login(agent, 'Log only');
  await onboard(agent, {});
  const [{ id: uid }] = await rows("SELECT id FROM athletes WHERE google_sub='Log only'");
  const goal = await active(uid);
  const saved = { ...process.env };
  t.after(() => {
    process.env = saved;
  });
  Object.assign(process.env, {
    STRAVA_COMPARISON_AGREEMENT: 'approved',
    STRAVA_AI_PROVIDERS: 'anthropic',
    ANTHROPIC_API_KEY: 'fixture',
  });
  await rows(
    "INSERT INTO connections(athlete,account,credentials,synced) VALUES($1,'log-only','secret',now())",
    [uid],
  );
  await rows(
    `INSERT INTO strava_cache(athlete,external_id,day,meters,seconds,sport)
    VALUES ($1,'run-1',$2,6200,1900,'Run'),($1,'run-2',$2::date-6,5000,1500,'TrailRun'),
    ($1,'run-3',$2::date-7,4000,1250,'VirtualRun'),($1,'ride-1',$2,13000,1800,'Ride')`,
    [uid, now],
  );
  await rows('UPDATE workouts SET day=day+30 WHERE goal=$1', [goal.id]);
  const calls: any[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, opts: RequestInit) => {
    calls.push(JSON.parse(JSON.parse(String(opts.body)).messages[0].content));
    const text = JSON.stringify({ answer: 'The last four weeks show no logged runs.', intent: 'discuss' });
    return Response.json({ stop_reason: 'end_turn', content: [{ type: 'text', text }] });
  });
  const manual = await enableChat(agent);
  const tracker = await agent.get('/community?range=week');
  const distance = tracker.text.match(/<th scope="row">Distance<\/th><td>([^<]+)/)![1];
  assert.notEqual(distance, '0 km');
  const page = await agent.get('/coach').expect(/Strava runs are in your log only/);
  assert.ok(page.text.includes('<dt>This week</dt><dd>' + distance + '</dd>'));
  await post(agent, '/coach', { preset: 'progress', chatContext: manual });
  await agent.get('/coach').expect(/Your Strava runs are saved in your run log/);
  assert.equal(calls.length, 0);
  await post(agent, '/coach', { question: 'How is my training going?', chatContext: manual });
  assert.equal(calls.length, 0);
  const updated = await post(agent, '/strava/comparison', { from: 'coach', comparison: 'yes' });
  assert.equal(updated.headers.location, '/coach');
  await agent.get('/coach').expect(/Allow AI replies/);
  await post(agent, '/coach', { preset: 'progress', chatContext: manual });
  assert.equal(calls.length, 0);
  const chatContext = await enableChat(agent);
  const stravaContext = (await agent.get('/coach')).text.match(/name="stravaContext" value="([^"]+)"/)![1];
  await post(agent, '/coach', { preset: 'progress', chatContext, stravaContext });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].weeks[0].due, 0);
  assert.equal(calls[0].recordedRunCount, 3);
  assert.deepEqual(calls[0].lastSevenDays, { runs: 2, loggedMeters: 11200, movingSeconds: 3400 });
  assert.equal(calls[0].weeks[0].loggedMeters, parseFloat(distance) * 1000);
  assert.deepEqual(calls[0].history, []);
  const [msg] = await rows('SELECT answer,ai_reply FROM messages WHERE athlete=$1 ORDER BY id DESC LIMIT 1', [
    uid,
  ]);
  assert.equal(msg.ai_reply, null);
  assert.match(msg.answer, /3 runs in your training log/);
  assert.doesNotMatch(msg.answer, /no logged runs/i);
});

test('consented Strava summaries guide AI proposals with provider and connection isolation', async (t) => {
  const athlete = request.agent(app);
  await login(athlete, 'AI summaries');
  await onboard(athlete, { display: 'Private Name' });
  const [{ id: uid }] = await rows("SELECT id FROM athletes WHERE google_sub='AI summaries'");
  const goal = await active(uid);
  const [first, next] = await schedule(uid, goal.id);
  for (const [w, km] of [
    [first, 5],
    [next, 10],
  ] as const) {
    await post(athlete, '/workout/' + w.id, {
      day: w.day,
      kind: 'easy',
      description: 'Private description',
      meters: km * 1000,
      seconds: '',
      status: 'planned',
    });
  }
  await pool.query(
    "INSERT INTO connections(athlete,account,credentials,synced,comparison) VALUES($1,'private-account','secret-credentials',now(),true)",
    [uid],
  );
  await pool.query(
    `INSERT INTO strava_cache(athlete,external_id,day,meters,seconds,sport,device,excluded,reviewed)
    VALUES ($1,'private-id',$2,5000,1530,'Run','private-device',false,false),
           ($1,'excluded',$2,9700,2500,'Run',null,true,true)`,
    [uid, now],
  );
  process.env.STRAVA_COMPARISON_AGREEMENT = 'approved';
  process.env.ANTHROPIC_API_KEY = 'fixture-claude';
  process.env.GEMINI_API_KEY = 'fixture-gemini';
  t.after(() => {
    for (const k of [
      'STRAVA_COMPARISON_AGREEMENT',
      'STRAVA_AI_PROVIDERS',
      'ANTHROPIC_API_KEY',
      'GEMINI_API_KEY',
    ])
      delete process.env[k];
  });
  const calls: any[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    const google = url.includes('googleapis');
    const body = JSON.parse(String(options.body));
    const input = JSON.parse(google ? body.contents[0].parts[0].text : body.messages[0].content);
    calls.push({ google, input });
    const text = JSON.stringify({
      answer: 'Your Strava mileage is consistent. Consider a lighter day.',
      intent: 'easier',
    });
    return Response.json(
      google
        ? { candidates: [{ finishReason: 'STOP', content: { parts: [{ text }] } }] }
        : { stop_reason: 'end_turn', content: [{ type: 'text', text }] },
    );
  });
  const ask = (chatContext: string, stravaContext?: string, question = 'Review my Strava mileage') =>
    post(athlete, '/coach', { question, chatContext, stravaContext });
  const getContext = async () =>
    (await athlete.get('/coach').expect(200)).text.match(/name="stravaContext" value="([^"]+)"/)?.[1];
  assert.equal(await getContext(), undefined);
  process.env.STRAVA_AI_PROVIDERS = 'anthropic';
  const claude = await enableChat(athlete);
  const scope = await getContext();
  assert.ok(scope);
  await ask(claude);
  await ask(claude, 'old-form');
  await post(athlete, '/coach', { question: 'Local review', stravaContext: scope });
  await pool.query("UPDATE connections SET problem='incomplete' WHERE athlete=$1", [uid]);
  await ask(claude, scope);
  await pool.query('UPDATE connections SET problem=null WHERE athlete=$1', [uid]);
  assert.equal(calls.length, 0);
  await ask(claude, scope);
  assert.equal(calls.length, 1);
  const { input } = calls[0];
  assert.equal(input.weeks.length, 4);
  assert.deepEqual(input.weeks[0].strava, { runs: 1, meters: 5000, movingSeconds: 1530, matchedRuns: 1 });
  assert.equal(input.weeks[0].loggedMeters, 5000);
  assert.equal(input.weeks[0].completed, 1);
  assert.equal(input.workouts.length, (await schedule(uid, goal.id)).length);
  assert.equal(input.workouts[0].status, 'done');
  assert.equal(input.workouts[1].daysFromNow, 1);
  assert.equal(input.workouts[1].plannedMeters, 10000);
  assert.equal(input.workouts.at(-1).day, goal.day);
  assert.equal(input.completedWorkoutCount, 1);
  assert.deepEqual(input.runs, [
    { day: now, kind: 'run', meters: 5000, movingSeconds: 1530, source: 'strava', workoutNumber: 1 },
  ]);
  assert.doesNotMatch(JSON.stringify(input), /private|credentials|Berlin|fixture|9700|excluded/i);
  assert.ok(!JSON.stringify(input).includes(scope));
  await athlete
    .get('/coach')
    .expect(/Your Strava mileage is consistent/)
    .expect(/Proposed change/);
  const [proposal] = await rows("SELECT * FROM proposals WHERE athlete=$1 AND state='pending'", [uid]);
  assert.equal(proposal.workout, next.id);
  assert.equal(proposal.replacement.meters, 7000);
  assert.equal((await schedule(uid, goal.id))[1].meters, 10000);
  await post(athlete, '/proposal/' + proposal.id, { action: 'accept' });
  assert.equal((await schedule(uid, goal.id))[1].meters, 7000);
  await ask(claude, scope, 'What changed?');
  assert.equal(calls[1].input.history.length, 1);
  delete process.env.ANTHROPIC_API_KEY;
  await ask(claude, scope);
  assert.equal(calls.length, 2);
  process.env.STRAVA_AI_PROVIDERS = 'anthropic,gemini';
  await ask(claude, scope);
  assert.equal(calls.length, 2);
  await post(athlete, '/coach/consent', { choice: claude }, 409);
  const gemini = await enableChat(athlete);
  await ask(gemini, scope);
  assert.equal(calls[2].google, true);
  assert.deepEqual(calls[2].input.history, []);
  assert.equal(calls[2].input.weeks[0].strava.meters, 5000);
  await post(athlete, '/strava/comparison', { comparison: 'no' });
  await ask(gemini, scope, 'Stale request');
  assert.equal(calls.length, 3);
  const manual = await enableChat(athlete);
  await ask(manual, undefined, 'Ordinary request');
  assert.deepEqual(calls[3].input.history, []);
  assert.equal(calls[3].input.weeks[0].strava, undefined);
  assert.deepEqual(calls[3].input.runs, []);
  await athlete.get('/coach').expect(/Turn on plan comparison/);
  await post(athlete, '/strava/comparison', { comparison: 'yes' });
  await post(athlete, '/coach/consent', { choice: gemini }, 409);
  const newConsent = await enableChat(athlete);
  const renewed = await getContext();
  assert.notEqual(renewed, scope);
  await ask(gemini, renewed);
  assert.equal(calls.length, 4);
  await ask(newConsent, renewed);
  assert.deepEqual(calls[4].input.history, []);
  await ask(newConsent, renewed, 'I am injured');
  assert.equal(calls.length, 5);
  await pool.query('DELETE FROM connections WHERE athlete=$1', [uid]);
});
test('Coach includes full personal history, keeps targets separate and rejects false empty-log replies', async (t) => {
  const agent = request.agent(app);
  await login(agent, 'History');
  await onboard(agent, {});
  const [{ id: uid }] = await rows("SELECT id FROM athletes WHERE google_sub='History'");
  const goal = await active(uid);
  const [first] = await schedule(uid, goal.id);
  const saved = { ...process.env };
  t.after(() => {
    process.env = saved;
  });
  Object.assign(process.env, {
    STRAVA_COMPARISON_AGREEMENT: 'approved',
    STRAVA_AI_PROVIDERS: 'anthropic',
    ANTHROPIC_API_KEY: 'fixture-only',
  });
  await agent.get('/coach').expect(/Connect with Strava for training/);
  await rows("UPDATE workouts SET status='done',kind='easy',meters=5555 WHERE id=$1", [first.id]);
  await rows(
    `INSERT INTO activities(athlete,day,kind,meters,seconds,source_id,excluded,title)
      VALUES ($1,$2,'long',12000,3600,'private-watch',false,'private title'),
             ($1,$3,'benchmark',4000,1200,null,false,null),
             ($1,$3,'run',9837,1400,null,true,null),
             ($1,$4,'run',9118,1500,null,false,null),
             (1,$3,'easy',3871,1000,null,false,null)`,
    [uid, add(now, -200), add(now, -35), add(now, 1)],
  );
  await rows(
    "INSERT INTO connections(athlete,account,credentials,synced,comparison) VALUES($1,'history','secret',now(),true)",
    [uid],
  );
  await rows(
    `INSERT INTO strava_cache(athlete,external_id,day,meters,seconds,sport)
      VALUES ($1,'duplicate',$2,4000,1200,'Run'),
             ($1,'trail',$3,6134,1567,'TrailRun')`,
    [uid, add(now, -35), add(now, -45)],
  );
  let input: any;
  t.mock.method(globalThis, 'fetch', async (_url: string, opts: RequestInit) => {
    input = JSON.parse(JSON.parse(String(opts.body)).messages[0].content);
    const text = JSON.stringify({ answer: 'No runs have been recorded.', intent: 'discuss' });
    return Response.json({ stop_reason: 'end_turn', content: [{ type: 'text', text }] });
  });
  const chatContext = await enableChat(agent);
  const page = await agent.get('/coach').expect(/3 runs in your training log/);
  const stravaContext = page.text.match(/name="stravaContext" value="([^"]+)"/)![1];
  await post(agent, '/coach', {
    preset: 'progress',
    chatContext,
    stravaContext,
  });
  assert.equal(input.recordedRunCount, 3);
  assert.equal(input.completedWorkoutCount, 1);
  assert.ok(input.weeks.every((week: any) => week.runs === 0));
  assert.deepEqual(
    input.runs.map((r: any) => [r.source, r.meters, r.workoutNumber]),
    [
      ['manual', 4000, null],
      ['strava', 6134, null],
      ['watch', 12000, null],
    ],
  );
  assert.doesNotMatch(JSON.stringify(input), /private|9837|9118|3871|secret/);
  const [message] = await rows('SELECT answer,ai_reply FROM messages WHERE athlete=$1', [uid]);
  assert.equal(message.ai_reply, null);
  assert.match(message.answer, /3 runs in your training log/);
  assert.doesNotMatch(message.answer, /No runs have been recorded/);
});
test('race API results retain signed identity, tampering falls back to manual entry and resets old sharing', async (t) => {
  const fixture = {
    series: {
      name: 'Berlin Marathon',
      url: 'https://getcoachsteve.com/races/berlin-marathon',
      location: { city: 'Berlin', country_code: 'DE' },
    },
    edition: {
      start_date: data.day,
      status: 'provisional',
      date_status: 'tentative',
      events: [{ id: 'rv_1', distance_meters: 42195 }],
    },
  };
  t.mock.method(globalThis, 'fetch', async () => Response.json({ results: [fixture] }));
  const result = await a.get('/races?q=Berlin').expect(200);
  const race = result.body[0];
  assert.equal(race.tentative, true);
  const g = await active(1);
  await onboard(a, { goal: g.id, ...race });
  const matched = await active(1);
  assert.equal(matched.provider_id, 'rv_1');
  assert.equal(matched.sharing, false);
  await onboard(a, { goal: g.id, ...race, name: 'Other event', source_url: 'javascript:bad()' });
  assert.equal((await active(1)).provider_id, null);
  await a.get('/').expect((r) => assert.ok(!r.text.includes('javascript:bad')));
});
test('failed sync separates unknown from missed and excludes future workouts', async () => {
  const { progress } = await import('../lib/progress');
  const g = await active(1),
    [w] = await schedule(1, g.id);
  const plan = [
    { ...w, day: add(now, -1), kind: 'easy', status: 'planned' },
    { ...w, day: add(now, 1), kind: 'easy', status: 'planned' },
  ];
  const gap = progress(plan, [], now, true, { ...g, started: add(now, -10) });
  assert.equal(gap.flatMap((s) => s.unknown).length, 1);
  assert.equal(gap.flatMap((s) => s.due).length, 1);
  assert.equal(gap.flatMap((s) => s.missed).length, 0);
  const fresh = progress(plan, [], now, false, { ...g, started: add(now, -10) });
  assert.equal(fresh.flatMap((s) => s.missed).length, 1);
});
test('Gemini follow-ups, private scope, model intent, outage fallback and safety override', async (t) => {
  process.env.GEMINI_API_KEY = 'fixture-only-key';
  const sent: any[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, opts: RequestInit) => {
    const data = JSON.parse(JSON.parse(String(opts.body)).contents[0].parts[0].text);
    sent.push({ url, headers: opts.headers, data });
    if (sent.length === 3) return new Response('', { status: 429 });
    const text = JSON.stringify({
      answer: 'A shorter outing leaves more time for recovery.',
      intent: 'easier',
    });
    return Response.json({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text }] } }] });
  });
  const goal = await active(1);
  await post(a, '/coach', { question: 'Local question' });
  assert.equal(sent.length, 0);
  const prompt = await a.get('/coach').expect(/Allow AI replies/);
  assert.doesNotMatch(prompt.text, /18 or older|Reply type|name="aiConsent"|name="chatContext"/);
  const offered = prompt.text.match(/name="choice" value="([a-f0-9]{64})"/)![1];
  await a.post('/coach/consent').send({ choice: offered }).expect(403);
  await post(b, '/coach/consent', { choice: offered }, 409);
  await post(a, '/coach', { question: 'Unconfirmed question', chatContext: offered });
  await post(a, '/coach/consent', { choice: 'off' });
  await a
    .get('/coach')
    .expect(/AI replies · Off/)
    .expect((r) => assert.doesNotMatch(r.text, /Allow AI replies/));
  const chatContext = await enableChat(a);
  await post(a, '/logout');
  await login(a, 'Alex');
  await a.get('/coach').expect(/AI replies · On/);
  assert.equal(sent.length, 0);
  await post(a, '/coach', {
    question: 'Could we dial it back a little?',
    chatContext,
  });
  await a.get('/coach').expect(/A shorter outing/);
  assert.equal((await active(1)).version, goal.version);
  assert.equal(sent[0].headers['x-goog-api-key'], 'fixture-only-key');
  assert.ok(
    !JSON.stringify(sent[0].data).match(/Runner|Other event|Local question|injured|Strava|fixture-only-key/),
  );
  await post(a, '/coach', {
    question: 'What is the benefit?',
    chatContext,
  });
  assert.equal(sent[1].data.history.length, 1);
  await post(b, '/coach', {
    question: 'Is my goal realistic?',
    chatContext: await enableChat(b),
  });
  assert.equal(sent[2].data.history.length, 0);
  await b.get('/coach').expect(/Using local guidance/);
  await post(a, '/coach', { question: 'I feel pain', chatContext });
  await post(a, '/coach', { question: 'Could I train?', chatContext });
  const oldToken = (await b.get('/coach')).text.match(/name="chatContext" value="([^"]+)"/)![1];
  await post(b, '/coach/consent', { choice: 'off' });
  await post(b, '/coach', { question: 'Revoked', chatContext: oldToken });
  await b.get('/coach').expect(/AI replies · Off/);
  await a.get('/coach').expect(/Pause running/);
  assert.equal(sent.length, 3);
  delete process.env.GEMINI_API_KEY;
});
test('admin allowlist, CSRF, model validation, key secrecy and selection persistence', async () => {
  const model = 'claude-haiku-5-5';
  await request(app).get('/admin').expect(303);
  await a.get('/admin').expect(403);
  process.env.ADMIN_GOOGLE_SUBS = 'not-a-runner, Alex';
  await a.get('/').expect(/href="\/admin"/);
  await b.get('/admin').expect(403);
  await post(b, '/admin/coach', { model: 'local' }, 403);
  await a.post('/admin/coach').send({ model: 'local' }).expect(403);
  await post(a, '/admin/coach', { model }, 400);
  process.env.ANTHROPIC_API_KEY = 'fixture-anthropic-secret';
  process.env.GEMINI_API_KEY = 'fixture-google-secret';
  await post(a, '/admin/coach', { model: 'claude-unlisted' }, 400);
  await post(a, '/admin/coach', { model });
  await a.get('/admin').expect(303).expect('Location', '/admin/tracker');
  await a.get('/admin/settings').expect(303).expect('Location', '/admin/tracker');
  await b.get('/admin/settings').expect(403);
  await a
    .get('/admin/tracker')
    .expect(200)
    .expect(/href="\/admin\/plans">Training plans/)
    .expect(/href="\/admin\/tracker"/)
    .expect(/href="\/admin\/coach"/)
    .expect((res) => assert.doesNotMatch(res.text, /active-model/));
  await b.get('/admin/coach').expect(403);
  const result = await a.get('/admin/coach').expect(200);
  assert.match(result.text, /value="claude-haiku-5-5" selected/);
  assert.doesNotMatch(result.text, /fixture-.*-secret/);
  const [settings] = await rows('SELECT * FROM coach_settings');
  assert.deepEqual(settings, { singleton: true, active_model: model });
  await b.get('/coach').expect((r) => assert.doesNotMatch(r.text, /anthropic|claude|haiku|gemini/i));
  delete process.env.ANTHROPIC_API_KEY;
  await b.get('/coach').expect(/Local guidance active/);
  await a.get('/admin/coach').expect(/saved model is unavailable/);
  delete process.env.ADMIN_GOOGLE_SUBS;
  await a.get('/admin').expect(403);
  delete process.env.GEMINI_API_KEY;
});
test('Claude structured requests, isolated provider history, stale consent and local fallback', async (t) => {
  process.env.ADMIN_GOOGLE_SUBS = 'Alex';
  process.env.GEMINI_API_KEY = 'fixture-google-secret';
  process.env.ANTHROPIC_API_KEY = 'fixture-anthropic-secret';
  const claude = 'claude-sonnet-5-5',
    gemini = 'gemini-3.8-flash';
  const calls: { url: string; headers: Record<string, string>; body: any }[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, opts: RequestInit) => {
    calls.push({ url, headers: opts.headers as Record<string, string>, body: JSON.parse(String(opts.body)) });
    const text = JSON.stringify({ answer: 'Review your recent sessions.', intent: 'discuss' });
    if (url.includes('googleapis'))
      return Response.json({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text }] } }] });
    if (calls.length === 4)
      return Response.json({
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: '{"answer":"Untrusted","intent":"approve"}' }],
      });
    if (calls.length === 5) return new Response('', { status: 429 });
    return Response.json({ stop_reason: 'end_turn', content: [{ type: 'text', text }] });
  });
  const ask = (chatContext: string, question: string) => post(b, '/coach', { question, chatContext });
  await post(a, '/admin/coach', { model: gemini });
  const googleChat = await enableChat(b);
  await ask(googleChat, 'Gemini context');
  await post(a, '/admin/coach', { model: claude });
  await ask(googleChat, 'Stale tab');
  await post(b, '/coach', { question: 'Local question' });
  await post(a, '/coach', { question: 'Active injury remains local', chatContext: googleChat });
  assert.equal(calls.length, 1);
  const claudeChat = await enableChat(b);
  await ask(claudeChat, 'Claude only');
  const first = calls[1];
  assert.equal(first.url, 'https://api.anthropic.com/v1/messages');
  assert.equal(first.headers['x-api-key'], 'fixture-anthropic-secret');
  assert.ok(first.headers['anthropic-version']);
  assert.ok(!first.headers['x-goog-api-key']);
  assert.equal(first.body.model, claude);
  assert.equal(first.body.system, calls[0].body.systemInstruction.parts[0].text);
  assert.match(first.body.system, /beginner/i);
  assert.match(first.body.system, /ambitious runner/i);
  assert.match(first.body.system, /without adding workload/i);
  assert.equal(first.body.output_config.format.type, 'json_schema');
  assert.equal(first.body.output_config.format.schema.additionalProperties, false);
  assert.deepEqual(JSON.parse(first.body.messages[0].content).history, []);
  assert.doesNotMatch(
    JSON.stringify(first.body),
    /Gemini context|Stale tab|Local question|fixture-.*-secret/,
  );
  await ask(claudeChat, 'What next?');
  assert.equal(JSON.parse(calls[2].body.messages[0].content).history[0].question, 'Claude only');
  await b
    .get('/coach')
    .expect(/Coach · /)
    .expect((r) => assert.doesNotMatch(r.text, /claude-sonnet-5-5/))
    .expect(/Review your recent sessions/);
  await ask(claudeChat, 'Invalid reply');
  await b
    .get('/coach')
    .expect(/Using local guidance/)
    .expect((r) => assert.doesNotMatch(r.text, /Untrusted/));
  await ask(claudeChat, 'Rate limited');
  assert.equal(calls.length, 5);
  await post(a, '/admin/coach', { model: gemini });
  await ask(await enableChat(b), 'Another Google question');
  const googleInput = JSON.parse(calls[5].body.contents[0].parts[0].text);
  assert.deepEqual(
    googleInput.history.map((item: { question: string }) => item.question),
    ['Gemini context'],
  );
  await post(a, '/admin/coach', { model: 'local' });
  await ask(claudeChat, 'Local setting');
  await b.get('/coach').expect(/Local guidance active/);
  assert.equal(calls.length, 6);
  delete process.env.ADMIN_GOOGLE_SUBS;
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.GEMINI_API_KEY;
});

test('5K, 10K and half marathon templates activate with the selected race distance', async () => {
  const agent = request.agent(app);
  await login(agent, 'Short races');
  await post(agent, '/preview', { ...data, template: 'steady-10000', km: '5' }, 400);
  for (const [distance, km, weeks] of [
    [5000, '5', 8],
    [10000, '10', 8],
    [21098, '21.0975', 10],
    [21098, '21.1', 10],
  ] as const) {
    const template = 'steady-' + distance;
    await onboard(agent, { name: 'Race ' + km, day: add(now, 100), km, template });
    const [goal] = await rows(
      'SELECT * FROM goals WHERE athlete=(SELECT id FROM athletes WHERE google_sub=$1) AND active',
      ['Short races'],
    );
    assert.equal(goal.template, template);
    const plan = await schedule(goal.athlete, goal.id);
    assert.equal(plan.length, weeks * 7);
    assert.equal(plan.at(-1)?.meters, Math.round(Number(km) * 1000));
    assert.equal(plan.at(-1)?.kind, 'race');
    assert.ok(plan.some((w) => w.kind === 'long' && w.meters));
  }
});

test('plan upgrade enables existing shorter plans without overwriting custom schedules', async () => {
  await pool.query(`UPDATE templates SET enabled=false;
    UPDATE templates SET full_name='Custom 5K' WHERE name='steady-5000';
    DELETE FROM migrations WHERE name='010_enable_shorter_plans.sql'`);
  await migrate();
  await seed();
  assert.deepEqual(
    (await rows('SELECT distance FROM templates WHERE enabled ORDER BY distance')).map((r) => r.distance),
    [5000, 10000, 21098],
  );
  assert.equal(
    (await rows("SELECT full_name FROM templates WHERE name='steady-5000'"))[0].full_name,
    'Custom 5K',
  );
});

test('plan administration protects edits, existing workouts and pending previews', async (t) => {
  process.env.ADMIN_GOOGLE_SUBS = 'Alex';
  t.after(() => {
    delete process.env.ADMIN_GOOGLE_SUBS;
  });
  const template = 'district-10k';
  const path = '/admin/plans/' + template;
  const toggle = path + '/availability';
  await pool.query(
    `INSERT INTO templates(name,full_name,distance,enabled,weeks,info)
    SELECT $1,'District 10K',distance,true,weeks,info FROM templates WHERE name='steady-10000'`,
    [template],
  );
  await a
    .get('/admin/plans')
    .expect(200)
    .expect(/District 10K/);
  await b.get('/admin/plans').expect(403);
  await b.get(path).expect(403);
  await post(b, path, {}, 403);
  await post(b, toggle, { enabled: 'false', revision: 1 }, 403);
  await a.post(toggle).type('form').send({ enabled: 'false', revision: 1 }).expect(403);
  await a.get('/admin/plans/does-not-exist').expect(404);
  await post(a, toggle, { enabled: 'invalid', revision: 1 }, 400);
  await post(a, path, { revision: 1, full_name: '', km: 0 }, 400);
  const athlete = request.agent(app);
  await login(athlete, 'Test 10K');
  const goal = { ...data, name: 'District 10K', km: '10', day: add(now, 100), template };
  await onboard(athlete, goal);
  const [runner] = await rows("SELECT id FROM athletes WHERE google_sub='Test 10K'");
  const current = await active(runner.id);
  const original = await schedule(runner.id, current.id);
  const draft = await post(athlete, '/preview', goal, 200);
  const preview = draft.text.match(/name="preview" value="([^"]+)"/)![1];
  await post(a, toggle, { enabled: 'false', revision: 1 });
  await post(a, toggle, { enabled: 'true', revision: 1 }, 409);
  await post(a, path, { revision: 1, full_name: 'Stale', source_url: '', km: 10 }, 409);
  await post(athlete, '/goals', { preview }, 409);
  await post(athlete, '/preview', goal, 400);
  await post(athlete, '/preview', { ...goal, goal: current.id, day: add(now, 101) }, 400);
  await athlete.get('/settings?new=1').expect((res) => assert.doesNotMatch(res.text, /value="district-10k"/));
  await athlete.get('/settings').expect(/Keep current schedule/);
  await onboard(athlete, { ...goal, goal: current.id, target: '00:52:30' });
  assert.equal((await active(runner.id)).template, template);
  assert.deepEqual(await schedule(runner.id, current.id), original);
  await post(a, toggle, { enabled: 'true', revision: 2 });
  await athlete.get('/settings?new=1').expect(/value="district-10k"/);
});

test('admins can create independent plans for the same distance and new distances', async (t) => {
  process.env.ADMIN_GOOGLE_SUBS = 'Alex';
  t.after(() => {
    delete process.env.ADMIN_GOOGLE_SUBS;
  });
  const body = { full_name: 'Marathon plus', km: '42.195', weeks: '12', copy: 'steady-42195', enabled: 'on' };
  await b.get('/admin/plans/new').expect(403);
  await post(b, '/admin/plans', body, 403);
  await a.post('/admin/plans').type('form').send(body).expect(403);
  for (const invalid of [
    { weeks: '0' },
    { weeks: '1.2' },
    { weeks: '53' },
    { km: '-1' },
    { full_name: ' ' },
  ]) {
    await post(a, '/admin/plans', { ...body, ...invalid }, 400);
  }
  await post(a, '/admin/plans', { ...body, copy: 'missing' }, 404);
  const [original] = await rows("SELECT * FROM templates WHERE name='steady-42195'");
  const create = async (values: Record<string, string>) => {
    const response = await post(a, '/admin/plans', values);
    const name = new URL(response.headers.location, 'http://localhost').pathname.split('/').pop()!;
    const [plan] = await rows('SELECT * FROM templates WHERE name=$1', [name]);
    assert.ok(plan.admin_edited);
    return plan;
  };
  const shorter = await create(body);
  const longer = await create({ ...body, weeks: '18' });
  const blank = await create({ km: '12.5', weeks: '4', full_name: 'Town run' });
  assert.equal(blank.enabled, false);
  assert.equal(blank.distance, 12500);
  assert.equal(blank.weeks.length, 4);
  assert.equal(blank.weeks[3].days[6].activity_type, 'race');
  assert.equal(shorter.weeks.length, 12);
  assert.deepEqual(shorter.weeks[0].days, original.weeks[4].days);
  assert.equal(shorter.weeks[0].week_number, 1);
  assert.deepEqual(shorter.info, original.info);
  assert.deepEqual(longer.weeks[2].days, original.weeks[0].days);
  assert.equal(longer.weeks[17].days[6].activity_type, 'race');
  assert.deepEqual((await rows("SELECT * FROM templates WHERE name='steady-42195'"))[0], original);
  const runner = request.agent(app);
  await login(runner, 'New plan runner');
  await runner
    .get('/settings?new=1')
    .expect(/12 weeks · Marathon plus/)
    .expect(/18 weeks · Marathon plus/);
  const [user] = await rows("SELECT id FROM athletes WHERE google_sub='New plan runner'");
  for (const plan of [shorter, longer]) {
    await onboard(runner, { template: plan.name, day: add(now, 180) });
    const g = await active(user.id);
    assert.equal(g.template, plan.name);
    assert.equal((await schedule(user.id, g.id)).length, plan.weeks.length * 7);
  }
  await post(a, '/admin/plans/' + shorter.name + '/availability', { enabled: 'false', revision: 1 });
  const choices = (await runner.get('/settings/plans').expect(200)).body.map((p: { name: string }) => p.name);
  assert.ok(
    !choices.includes(shorter.name) && choices.includes(longer.name) && !choices.includes(blank.name),
  );
});
