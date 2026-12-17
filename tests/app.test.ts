import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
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
  const result = await post(agent, '/auth/google');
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
  status = 200;
  deleted = true;
  await pool.query('UPDATE connections SET retry_at=now()');
  const { runWorker } = await import('../lib/strava');
  await runWorker();
  assert.equal((await rows('SELECT * FROM strava_cache')).length, 0);
  await post(a, '/strava/disconnect');
  assert.equal((await rows('SELECT * FROM connections')).length, 0);
});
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
    .expect(/Weekly volume/)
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
const { similar } = await import('../lib/social');
test('race edition similarity rejects conflicting locations, years, identities and distances', () => {
  const race = { ...data, distance: 42195 },
    other = { ...race, name: 'BMW Berlin Marathon' };
  assert.ok(similar(race, other));
  for (const mismatch of [
    { day: add(race.day, 365) },
    { city: 'Hamburg' },
    { distance: 21098 },
    { name: 'Boston Marathon' },
  ])
    assert.ok(!similar(race, { ...other, ...mismatch }));
  assert.ok(!similar({ ...race, provider_id: 'a' }, { ...other, provider_id: 'b' }));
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
  await a.get('/community').expect(/No matches yet/);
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
  await pool.query('UPDATE connections SET comparison=true WHERE athlete=1');
  const snapshot = await overview(1, now, g);
  assert.equal(snapshot.stats[0].meters, 8100);
  assert.ok(snapshot.log.some((x) => x.id < 0 && x.excluded));
  const imported = snapshot.log.find((x) => x.id < 0 && !x.excluded)!;
  await post(b, '/cached/' + -imported.id, { action: 'exclude' }, 404);
  await post(a, '/cached/' + -imported.id, { action: 'exclude' });
  await post(a, '/strava/sync');
  assert.equal((await overview(1, now, g)).stats[0].meters, 5000);
  await a.get('/activities').expect(/Private plan comparison is on/);
  await post(a, '/strava/disconnect');
  delete process.env.STRAVA_COMPARISON_AGREEMENT;
  assert.equal((await overview(1, now, g)).log.length, 2);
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
  await a.get('/coach').expect(/Gemini to answer/);
  await post(a, '/coach', { question: 'Could we dial it back a little?', aiModel: 'gemini-3.8-flash' });
  await a.get('/coach').expect(/A shorter outing/);
  assert.equal((await active(1)).version, goal.version);
  assert.equal(sent[0].headers['x-goog-api-key'], 'fixture-only-key');
  assert.ok(
    !JSON.stringify(sent[0].data).match(/Runner|Other event|Local question|injured|Strava|fixture-only-key/),
  );
  await post(a, '/coach', { question: 'What is the benefit?', aiModel: 'gemini-3.8-flash' });
  assert.equal(sent[1].data.history.length, 1);
  await post(b, '/coach', { question: 'Is my goal realistic?', aiModel: 'gemini-3.8-flash' });
  assert.equal(sent[2].data.history.length, 0);
  await b.get('/coach').expect(/Using local guidance/);
  await post(a, '/coach', { question: 'I feel pain', aiModel: 'gemini-3.8-flash' });
  await post(a, '/coach', { question: 'Could I train?', aiModel: 'gemini-3.8-flash' });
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
  await a
    .get('/admin')
    .expect(200)
    .expect(/Training plans/)
    .expect((res) => assert.doesNotMatch(res.text, /active-model/));
  await b.get('/admin/coach').expect(403);
  const result = await a.get('/admin/coach').expect(200);
  assert.match(result.text, /value="claude-haiku-5-5" selected/);
  assert.doesNotMatch(result.text, /fixture-.*-secret/);
  const [settings] = await rows('SELECT * FROM coach_settings');
  assert.deepEqual(settings, { singleton: true, active_model: model });
  await b.get('/coach').expect(/Anthropic \(claude-haiku-5-5\)/);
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
  const ask = (aiModel: string, question: string) => post(b, '/coach', { question, aiModel });
  await post(a, '/admin/coach', { model: gemini });
  await ask(gemini, 'Gemini context');
  await post(a, '/admin/coach', { model: claude });
  await ask(gemini, 'Stale tab');
  await post(b, '/coach', { question: 'Local question' });
  await post(a, '/coach', { question: 'Active injury remains local', aiModel: claude });
  assert.equal(calls.length, 1);
  await ask(claude, 'Claude only');
  const first = calls[1];
  assert.equal(first.url, 'https://api.anthropic.com/v1/messages');
  assert.equal(first.headers['x-api-key'], 'fixture-anthropic-secret');
  assert.ok(first.headers['anthropic-version']);
  assert.ok(!first.headers['x-goog-api-key']);
  assert.equal(first.body.model, claude);
  assert.equal(first.body.output_config.format.type, 'json_schema');
  assert.equal(first.body.output_config.format.schema.additionalProperties, false);
  assert.deepEqual(JSON.parse(first.body.messages[0].content).history, []);
  assert.doesNotMatch(
    JSON.stringify(first.body),
    /Gemini context|Stale tab|Local question|fixture-.*-secret/,
  );
  await ask(claude, 'What next?');
  assert.equal(JSON.parse(calls[2].body.messages[0].content).history[0].question, 'Claude only');
  await b
    .get('/coach')
    .expect(/claude-sonnet-5-5 · /)
    .expect(/Review your recent sessions/);
  await ask(claude, 'Invalid reply');
  await b
    .get('/coach')
    .expect(/Using local guidance/)
    .expect((r) => assert.doesNotMatch(r.text, /Untrusted/));
  await ask(claude, 'Rate limited');
  assert.equal(calls.length, 5);
  await post(a, '/admin/coach', { model: gemini });
  await ask(gemini, 'Another Google question');
  const googleInput = JSON.parse(calls[5].body.contents[0].parts[0].text);
  assert.deepEqual(
    googleInput.history.map((item: { question: string }) => item.question),
    ['Gemini context'],
  );
  await post(a, '/admin/coach', { model: 'local' });
  await ask(claude, 'Local setting');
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
