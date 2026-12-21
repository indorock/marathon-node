import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import sharp from 'sharp';
import { testDatabase } from './database';
const { migrate, rows, finish } = await testDatabase();
const { createApp } = await import('../server');
const { trackerConfig } = await import('../lib/tracker/config');
const { activityMessage, mapOrigin, postActivity, recap } = await import('../lib/tracker/slack');
const { poll } = await import('../lib/tracker/poller');
const { leaders, latest, personalTotals, totalsPeriods } = await import('../lib/tracker/data');
const { today, add } = await import('../lib/plan');
const app = createApp({
  url: (state) => '/mock/' + state,
  verify: async (code) => ({ sub: code, name: code }),
});
const a = request.agent(app),
  b = request.agent(app),
  c = request.agent(app);
async function post(agent: typeof a, path: string, data: Record<string, unknown> = {}, code = 303) {
  const login = await agent.get('/login');
  return agent
    .post(path)
    .type('form')
    .send({ ...data, _csrf: login.text.match(/name="_csrf" value="([^"]+)"/)![1] })
    .expect(code);
}
async function login(agent: typeof a, code: string, status = 303) {
  await agent.get('/join').query({ token: process.env.INVITE_TOKEN }).expect(200);
  const result = await post(agent, '/auth/google', { joining: 'yes' });
  return agent
    .get('/auth/google/callback')
    .query({ state: result.headers.location.split('/').pop(), code })
    .expect(status);
}
const now = today('UTC');
before(async () => {
  await migrate();
  process.env.ADMIN_GOOGLE_SUBS = 'Pat';
  await login(a, 'Pat');
  await login(b, 'Lee');
  assert.equal((await login(c, 'Jo')).headers.location, '/activities#strava');
  await rows(`INSERT INTO races(name,day,distance) VALUES('Park 5K','2031-02-02',5000),('Coast marathon','2032-03-03',42195);
 INSERT INTO goals(athlete,race,target,discover) VALUES(1,1,1450,true),(2,2,16200,true)`);
});
after(finish);

test('all members can browse and share across distances, even without goals', async () => {
  await request(app).get('/community').expect(303).expect('location', '/login');
  await c
    .get('/activities')
    .expect(200)
    .expect(/Connect with Strava/);
  await c
    .get('/community')
    .expect(200)
    .expect(/Coast marathon/)
    .expect(/Park 5K/);
  await a
    .get('/community')
    .expect((r) => assert.doesNotMatch(r.text, /\bJo\b|All runners|#members/))
    .expect(/Coast marathon/);
  await post(a, '/community', { goal: 1, other: 2, action: 'follow' });
  await b.get('/community').expect(/Follows you/);
  const run = { day: now, kind: 'easy', meters: 5000, seconds: 1500, elevation: 41, title: 'Canal <loop>' };
  await post(c, '/activities', { ...run, shared: 'yes' });
  await post(b, '/activities', { ...run, title: 'Private entry' });
  await b
    .get('/community')
    .expect(/Canal &lt;loop&gt;/)
    .expect(/5:00 \/km/)
    .expect(/41 m/)
    .expect((r) => assert.doesNotMatch(r.text, /Private entry/));
  await a.get('/').expect(/Canal &lt;loop&gt;/);
  assert.equal((await latest(21)).length, 1);
  const own = { runs: 1, meters: 5000, seconds: 1500 };
  const empty = { runs: 0, meters: 0, seconds: 0 };
  assert.deepEqual(await personalTotals(1, now), { selected: empty, total: empty });
  assert.deepEqual(await personalTotals(2, now), { selected: own, total: own });
  assert.deepEqual(await personalTotals(3, now), { selected: own, total: own });
  await a.get('/community?athlete=2').expect(/<th scope="row">Runs<\/th><td>0<\/td><td>0<\/td>/);
  await c.get('/community').expect(/<th scope="row">Runs<\/th><td>1<\/td><td>1<\/td>/);
  await c
    .get('/community')
    .query({ range: 'custom', from: now, to: now, page: 2 })
    .expect(200)
    .expect((r) =>
      assert.ok(
        r.text.includes('/community?page=1&amp;range=custom&amp;from=' + now + '&amp;to=' + now + '#recent'),
      ),
    );
  for (const query of [
    { range: 'other' },
    { range: 'custom', from: '2024-02-30', to: now },
    { range: 'custom', from: now },
    { range: 'custom', from: now, to: add(now, -1) },
    { range: 'custom', from: now, to: add(now, 2) },
  ])
    await c.get('/community').query(query).expect(400);
  await post(a, '/community/hide', { activity: 1 }, 404);
  await post(c, '/community/hide', { activity: 1 });
  assert.deepEqual(await personalTotals(3, now), { selected: own, total: own });
  assert.equal((await latest(21)).length, 0);
  await post(a, '/activities/1', { ...run, action: 'save' }, 404);
  await post(c, '/activities/1', { ...run, action: 'save' });
  assert.equal((await latest(21)).length, 0);
  process.env.MEMBER_GOOGLE_SUBS = 'Pat, Lee';
  await c.get('/community').expect(403);
  await login(request.agent(app), 'Uninvited', 403);
  await b.get('/community').expect(200);
  delete process.env.MEMBER_GOOGLE_SUBS;
});

test('environment settings validate booleans, IDs and polling intervals without exposing tokens', async () => {
  assert.deepEqual(trackerConfig({}), {
    channel: null,
    channel_name: null,
    testChannel: null,
    runs_only: true,
    enabled: true,
    minutes: 10,
  });
  assert.equal(trackerConfig({ SLACK_CHANNEL_ID: 'C42' }).channel_name, 'C42');
  assert.equal(trackerConfig({ STRAVA_POLLING_ENABLED: '0' }).enabled, false);
  assert.throws(() => trackerConfig({ STRAVA_RUNS_ONLY: 'maybe' }), /STRAVA_RUNS_ONLY/);
  assert.throws(() => trackerConfig({ SLACK_CHANNEL_ID: '#running' }), /SLACK_CHANNEL_ID/);
  for (const value of ['1', '61', '2.1', 'soon']) {
    assert.throws(
      () => trackerConfig({ STRAVA_POLL_INTERVAL_MINUTES: value }),
      /STRAVA_POLL_INTERVAL_MINUTES/,
    );
  }
  assert.equal((await rows("SELECT to_regclass('tracker_settings') AS old"))[0].old, null);
});

test('the global Slack switch requires admin access, CSRF and an explicit state', async () => {
  await a.get('/admin/tracker').expect(/role="switch" aria-checked="true"/);
  await post(b, '/admin/tracker/slack', { enabled: 'off' }, 403);
  await a.post('/admin/tracker/slack').type('form').send({ enabled: 'off' }).expect(403);
  await post(a, '/admin/tracker/slack', { enabled: 'invalid' }, 400);
  await a.get('/admin/tracker').expect(/role="switch" aria-checked="true"/);
  for (let i = 0; i < 2; i++) await post(a, '/admin/tracker/slack', { enabled: 'off' });
  await a.get('/admin/tracker').expect(/role="switch" aria-checked="false"/);
  await b.get('/coach/notifications').expect(/administrator has paused Slack/);
  await post(a, '/admin/tracker/slack', { enabled: 'on' });
});

test('only admins can save or clear a valid Slack activity cutoff, independently of the switch', async () => {
  const path = '/admin/tracker/slack/date';
  await post(b, path, { after: now }, 403);
  await a.post(path).type('form').send({ after: now }).expect(403);
  await post(a, path, { after: '2027-02-29' }, 400);
  await post(a, path, { after: '0000-01-01' }, 400);
  await post(a, path, {}, 400);
  await post(a, '/admin/tracker/slack', { enabled: 'off' });
  await post(a, path, { after: '2028-02-29' });
  await a
    .get('/admin/tracker')
    .expect(/name="after" value="2028-02-29"/)
    .expect(/aria-checked="false"/);
  await post(a, '/admin/tracker/slack', { enabled: 'on' });
  await a.get('/admin/tracker').expect(/name="after" value="2028-02-29"/);
  await post(a, path, { clear: 'yes' });
  await a.get('/admin/tracker').expect(/name="after" value=""/);
});

test('admins can preview an encoded invitation and close registration without losing access', async (t) => {
  const saved = process.env.INVITE_TOKEN!;
  t.after(() => {
    process.env.INVITE_TOKEN = saved;
  });
  process.env.INVITE_TOKEN = 'fixture&token+with=symbols';
  const page = await a.get('/admin/tracker').expect(200);
  const link = new URL(page.text.match(/href="([^"]+)" id="invite-link"/)![1]);
  assert.equal(link.pathname, '/join');
  assert.equal(link.searchParams.get('token'), process.env.INVITE_TOKEN);
  await a.get(link.pathname + link.search).expect(/already signed in/);
  await request(app)
    .get(link.pathname + link.search)
    .expect(/Join <span>Stride/);
  delete process.env.INVITE_TOKEN;
  await a
    .get('/admin/tracker')
    .expect(/New registrations are closed/)
    .expect((r) => assert.doesNotMatch(r.text, /id="invite-link"/));
});

test('Resend test is admin-only, checks configuration and sends only a fixed sample', async (t) => {
  const saved = { ...process.env };
  t.after(() => {
    process.env = saved;
  });
  const path = '/admin/tracker/test-email';
  const form = { email: ' test@example.com ', requestId: '30973cfc-1ead-4b9e-88ad-8d85c159492b' };
  const requests: { url: string; headers: Headers; body: any }[] = [];
  let status = 200;
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    requests.push({ url, headers: new Headers(options.headers), body: JSON.parse(String(options.body)) });
    if (!status) throw Error('private network detail');
    return Response.json(status === 200 ? { id: 'sample' } : { message: 'private provider detail' }, {
      status,
    });
  });
  await a.get('/admin/tracker').expect(/<button disabled>Send test email/);
  await post(a, path, form, 503);
  process.env.COACH_EMAIL_RESEND_API_KEY = 'fixture-resend';
  await post(a, path, form, 503);
  process.env.COACH_EMAIL_FROM = 'Coach <coach@example.com>';
  await post(b, path, form, 403);
  await a.post(path).type('form').send(form).expect(403);
  await post(a, path, { ...form, email: 'one@example.org,two@example.org' }, 400);
  await post(a, path, { ...form, requestId: 'bad' }, 400);
  assert.equal(requests.length, 0);
  const sent = await post(a, path, { ...form, subject: 'replace me', text: 'replace me' });
  assert.equal(sent.headers.location, '/admin/tracker#test-email');
  assert.equal(requests.length, 1);
  const { url, headers, body } = requests[0];
  assert.equal(url, 'https://api.resend.com/emails');
  assert.equal(headers.get('Authorization'), 'Bearer fixture-resend');
  assert.equal(headers.get('Idempotency-Key'), 'stride-test-email/' + form.requestId);
  assert.deepEqual(body.to, ['test@example.com']);
  assert.equal(body.from, process.env.COACH_EMAIL_FROM);
  assert.equal(body.subject, 'Stride · Test email');
  assert.doesNotMatch(body.text, /replace me|fixture-resend|Park 5K/);
  await a
    .get('/admin/tracker')
    .expect(/Resend accepted the test email/)
    .expect((r) => assert.doesNotMatch(r.text, /fixture-resend|test@example.com/));
  await a.get('/admin/tracker').expect((r) => assert.doesNotMatch(r.text, /Resend accepted/));
  status = 403;
  await post(a, path, form);
  await a
    .get('/admin/tracker')
    .expect(/HTTP 403/)
    .expect((r) => assert.doesNotMatch(r.text, /private provider detail|fixture-resend/));
  status = 0;
  await post(a, path, form);
  await a
    .get('/admin/tracker')
    .expect(/could not confirm the send/)
    .expect((r) => assert.doesNotMatch(r.text, /private network detail/));
  assert.deepEqual(await rows('SELECT id FROM coach_channels'), []);
  assert.deepEqual(await rows('SELECT athlete FROM coach_email_codes'), []);
});

test('only an admin can delete a reviewed Slack post and its delivery remains claimed', async (t) => {
  const saved = { ...process.env };
  t.after(async () => {
    process.env = saved;
    await rows("DELETE FROM tracker_deliveries WHERE key='week-fixture'");
    await rows('UPDATE slack_settings SET enabled=true');
  });
  const path = '/admin/tracker/slack/message';
  const permalink = 'https://club.slack.com/archives/C1/p1797840262000089';
  const review = { action: 'review', link: permalink + '?thread_ts=1797840222.123456&cid=C1' };
  const target = { channel: 'C1', ts: '1797840262.000089' };
  const requests: { url: string; method?: string; body: unknown }[] = [];
  let error = '';
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    requests.push({ url, method: options.method, body: options.body && JSON.parse(String(options.body)) });
    if (options.method === 'GET') return Response.json({ ok: true, channel: 'C1', permalink });
    if (error === 'timeout') throw Error('private network detail');
    return Response.json(error ? { ok: false, error } : { ok: true, ...target });
  });
  process.env.SLACK_BOT_TOKEN = 'xoxb-fixture';
  process.env.SLACK_CHANNEL_ID = 'C1';
  await rows("INSERT INTO tracker_deliveries(key,sent) VALUES('week-fixture',true)");
  await rows('UPDATE slack_settings SET enabled=false');
  await post(b, path, review, 403);
  await a.post(path).type('form').send(review).expect(403);
  await post(a, path, { action: 'delete', ...target });
  for (const link of [permalink.replace('C1', 'C2'), permalink.replace('com/', 'com.evil/'), permalink + '1'])
    await post(a, path, { action: 'review', link });
  assert.equal(requests.length, 0);
  await post(a, path, { action: 'review', link: permalink.replace('club.', 'other.') });
  await a.get('/admin/tracker').expect(/does not match/);
  async function select() {
    const response = await post(a, path, review);
    assert.equal(response.headers.location, '/admin/tracker#slack-message');
    const page = await a.get('/admin/tracker').expect(/Delete permanently/);
    assert.doesNotMatch(page.text, /xoxb-fixture/);
    return { action: 'delete', confirmation: page.text.match(/name="confirmation" value="([^"]+)"/)![1] };
  }
  const cancelled = await select();
  await post(a, path, { ...cancelled, action: 'cancel' });
  await post(a, path, cancelled);
  const expired = await select();
  const later = Date.now() + 301000;
  const clock = t.mock.method(Date, 'now', () => later);
  await post(a, path, expired);
  clock.mock.restore();
  await a.get('/admin/tracker').expect(/no longer valid/);
  const confirm = await select();
  await post(b, path, confirm, 403);
  await post(a, path, { ...confirm, confirmation: cancelled.confirmation });
  assert.ok(
    requests.every(
      (r) =>
        r.method === 'GET' &&
        r.url === 'https://slack.com/api/chat.getPermalink?channel=C1&message_ts=1797840262.000089',
    ),
  );
  await post(a, path, { ...confirm, channel: 'C2', ts: '1797840262.123456' });
  await a.get('/admin/tracker').expect(/Message deleted from Slack/);
  await post(a, path, confirm);
  assert.deepEqual(
    requests.filter((r) => r.method === 'POST'),
    [{ url: 'https://slack.com/api/chat.delete', method: 'POST', body: target }],
  );
  assert.deepEqual(await rows("SELECT sent FROM tracker_deliveries WHERE key='week-fixture'"), [
    { sent: true },
  ]);
  error = 'cant_delete_message';
  await post(a, path, await select());
  await a.get('/admin/tracker').expect(/only delete its own/);
  error = 'timeout';
  await post(a, path, await select());
  await a.get('/admin/tracker').expect(/Could not confirm deletion/);
});

test('admin settings, channel validation, pause, lock and deduplication', async (t) => {
  await b.get('/admin/tracker').expect(403);
  await a
    .get('/admin/tracker')
    .expect(200)
    .expect(/SLACK_BOT_TOKEN/);
  await a.post('/admin/tracker/sync').expect(403);
  await post(a, '/admin/tracker/sync', { days: 3 }, 400);
  await post(a, '/admin/tracker', { channel: 'C2', minutes: 15 }, 404);
  Object.assign(process.env, {
    SLACK_BOT_TOKEN: 'fixture-secret',
    SLACK_CHANNEL_ID: 'C1',
    SLACK_CHANNEL_NAME: 'running',
    STRAVA_POLLING_ENABLED: 'false',
    STRAVA_POLL_INTERVAL_MINUTES: '15',
  });
  const messages: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    assert.equal(url, 'https://slack.com/api/chat.postMessage');
    messages.push(String(options.body));
    return Response.json({ ok: true });
  });
  await a
    .get('/admin/tracker')
    .expect(/#running/)
    .expect(/Paused/)
    .expect((r) => assert.doesNotMatch(r.text, /fixture-secret|Save configuration/));
  assert.equal(messages.length, 0);
  await post(c, '/community/sharing', { slack: 'C2' }, 409);
  await post(c, '/community/sharing', { slack: 'C1' });
  await post(c, '/activities/1', {
    day: now,
    kind: 'easy',
    meters: 5000,
    seconds: 1500,
    title: 'Canal loop',
    shared: 'yes',
    action: 'save',
  });
  assert.equal((await poll()).status, 'paused');
  await post(a, '/admin/tracker/slack', { enabled: 'off' });
  process.env.SLACK_TEST_CHANNEL_ID = 'Ctest';
  await a.get('/admin/tracker').expect((r) => assert.doesNotMatch(r.text, /Send sample recap/));
  await post(a, '/admin/tracker/test', { requestId: '30973cfc-1ead-4b9e-88ad-8d85c159492b' }, 409);
  await post(a, '/admin/tracker/sync', { days: 2 });
  await c
    .get('/community')
    .expect(/Slack sync is off/)
    .expect(/value="C1" checked/);
  assert.equal(messages.length, 0);
  assert.equal((await rows('SELECT key FROM tracker_deliveries')).length, 0);
  await post(a, '/admin/tracker/slack', { enabled: 'on' });
  await post(a, '/admin/tracker/slack/date', { after: now });
  await post(a, '/admin/tracker/sync', { days: 30 });
  assert.equal(messages.length, 0);
  assert.equal((await rows('SELECT key FROM tracker_deliveries')).length, 0);
  await post(a, '/admin/tracker/slack/date', { after: add(now, -1) });
  await post(a, '/admin/tracker/sync', { days: 2 });
  await a.get('/admin/tracker').expect(/posted 1 to Slack/);
  await post(a, '/admin/tracker/slack/date', { clear: 'yes' });
  await Promise.all([poll(2), poll(2)]);
  assert.equal(messages.length, 1);
  assert.match(messages[0], /Canal loop/);
  assert.doesNotMatch(messages[0], /Private entry/);
  assert.equal(JSON.parse(messages[0]).channel, 'C1');
  process.env.STRAVA_POLLING_ENABLED = 'true';
  process.env.STRAVA_RUNS_ONLY = 'false';
  await a
    .get('/admin/tracker')
    .expect(/Every 15 minutes/)
    .expect(/All sports/);
  process.env.SLACK_TEST_CHANNEL_ID = 'Ctest';
  const requestId = '30973cfc-1ead-4b9e-88ad-8d85c159492b';
  await post(a, '/admin/tracker/test', { requestId });
  await post(a, '/admin/tracker/test', { requestId });
  assert.equal(messages.length, 2);
  assert.match(messages[1], /Sample r\./);
  assert.match(messages[1], /Ctest/);
  await post(c, '/community/sharing', {});
});

test('Strava authorization automatically enables the feed, rankings, Slack posts and routes', async (t) => {
  Object.assign(process.env, {
    SLACK_MAP_BASE_URL: 'https://stride.example.com/',
    STRAVA_CLIENT_ID: 'test',
    STRAVA_CLIENT_SECRET: 'fixture',
    STRAVA_TOKEN_KEY: Buffer.alloc(32, 7).toString('base64'),
  });
  const messages: string[] = [];
  const run = {
    id: 123,
    distance: 7004.9,
    moving_time: 1200,
    elapsed_time: 1800,
    start_date: new Date(Date.now() - 46 * 60000).toISOString(),
    sport_type: 'TrailRun',
    visibility: 'everyone',
    name: 'Cliff run',
    total_elevation_gain: 120.3,
    map: { summary_polyline: '_p~iF~ps|U_ulLnnqC_mqNvxq`@' },
  };
  let activityList = [
    run,
    { ...run, id: 124, visibility: 'followers_only', name: 'Hidden' },
    { ...run, id: 125, sport_type: 'Ride', name: 'Bike ride' },
  ];
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    if (url.endsWith('/oauth/token'))
      return Response.json({
        athlete: { id: 123 },
        access_token: 'token',
        refresh_token: 'refresh',
        expires_at: Date.now() / 1000 + 3600,
      });
    if (url.endsWith('chat.postMessage')) {
      messages.push(String(options.body));
      return Response.json({ ok: true });
    }
    if (url.startsWith('https://tile.openstreetmap.org/')) return new Response('', { status: 404 });
    if (url.endsWith('/oauth/deauthorize')) return Response.json({});
    return Response.json(url.includes('page=1&') ? activityList : []);
  });
  const connect = await post(b, '/strava/connect');
  await b
    .get('/strava/callback')
    .query({
      state: new URL(connect.headers.location).searchParams.get('state'),
      code: 'abc',
      scope: 'activity:read',
    })
    .expect(303);
  // No extra form or environment flag between authorization and publication.
  await a.get('/community').expect(/Cliff run/);
  await a.get('/').expect(/Cliff run/);
  await b
    .get('/community')
    .expect((r) => assert.doesNotMatch(r.text, /name="share_public"|name="share_map"/));
  assert.equal((await latest(21)).length, 3);
  const weekly = await leaders(true, false, new Date(run.start_date));
  assert.ok(weekly.ranking.some((r) => r.name === 'Lee' && r.meters === run.distance));
  assert.equal((await poll(2)).posted, 0);
  await a
    .get('/community')
    .expect(/Cliff run/)
    .expect(/Bike ride/)
    .expect(/120 m/)
    .expect((r) => assert.doesNotMatch(r.text, /Hidden/));
  await b.get('/activities').expect((r) => assert.doesNotMatch(r.text, /activities\/125/));
  const [{ map_key }] = await rows("SELECT map_key FROM strava_cache WHERE external_id='123'");
  await request(app)
    .get('/api/map/' + map_key + '.png')
    .expect(200)
    .expect('Content-Type', /png/);
  process.env.STRAVA_RUNS_ONLY = 'true';
  assert.equal((await latest(21)).length, 2);
  await a.get('/community').expect((r) => assert.doesNotMatch(r.text, /Bike ride/));
  run.start_date = new Date(Date.now() - 75 * 60000).toISOString();
  run.name = 'Renamed cliff run';
  await post(a, '/admin/tracker/slack', { enabled: 'off' });
  assert.equal((await poll(2)).posted, 0);
  await a.get('/community').expect(/Renamed cliff run/);
  assert.equal(messages.length, 0);
  await post(a, '/admin/tracker/slack', { enabled: 'on' });
  const loggedDay = today('UTC', new Date(run.start_date));
  await post(a, '/admin/tracker/slack/date', { after: loggedDay });
  assert.equal((await poll(2)).posted, 0);
  assert.equal(messages.length, 0);
  await post(a, '/admin/tracker/slack/date', { after: add(loggedDay, -1) });
  // A date filter cannot distinguish two activities on the day of a restore.
  await rows('UPDATE slack_settings SET sync_start=$1', [run.start_date]);
  await post(a, '/admin/tracker/slack/date', { clear: 'yes' });
  assert.equal((await poll(30)).posted, 0);
  assert.ok((await leaders(true, false, new Date(run.start_date))).ranking.some((r) => r.name === 'Lee'));
  assert.ok((await leaders(false, false, new Date(run.start_date))).ranking.some((r) => r.name === 'Lee'));
  await rows("UPDATE slack_settings SET sync_start=sync_start-interval '1 second'");
  await rows("INSERT INTO slack_exclusions VALUES(encode(sha256(convert_to('strava-123','UTF8')),'hex'))");
  assert.equal((await poll(30)).posted, 0);
  assert.ok((await leaders(true, false, new Date(run.start_date))).ranking.some((r) => r.name === 'Lee'));
  await request(app)
    .get('/api/map/' + map_key + '.png')
    .expect(200);
  assert.equal(messages.length, 0);
  await rows('DELETE FROM slack_exclusions');
  assert.equal((await poll(2)).posted, 1);
  await rows('UPDATE slack_settings SET sync_start=NULL');
  await post(a, '/admin/tracker/slack/date', { clear: 'yes' });
  const activityUrl = 'https://www.strava.com/activities/123';
  const date = new Date(run.start_date);
  const localTime = `<!date^${Math.floor(date.getTime() / 1000)}^{date_short_pretty} at {time}|${date.toUTCString()}>`;
  const stats = ['7.00 km', '20m 0s', '2:51 /km', '120 m elevation', localTime];
  const sent = JSON.parse(messages[0]);
  assert.deepEqual(sent, {
    channel: 'C1',
    text: 'Lee just logged a trailrun: Renamed cliff run — ' + stats.join(' | '),
    blocks: [
      {
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: `:athletic_shoe: *Lee* just logged a trailrun\n*<${activityUrl}|Renamed cliff run>*`,
        },
      },
      { type: 'context', elements: [{ type: 'mrkdwn', text: stats.join('  •  ') }] },
      {
        type: 'image',
        image_url: 'https://stride.example.com/api/map/' + map_key + '.png',
        alt_text: 'Route map for Renamed cliff run',
      },
      { type: 'context', elements: [{ type: 'mrkdwn', text: '<' + activityUrl + '|View on Strava →>' }] },
    ],
    unfurl_links: false,
  });
  const image = await request(app).get(new URL(sent.blocks[2].image_url!).pathname).expect(200);
  const metadata = await sharp(image.body).metadata();
  assert.deepEqual([metadata.format, metadata.width, metadata.height], ['png', 384, 240]);
  assert.equal((await poll(2)).posted, 0);
  await a.get('/community').expect((r) => assert.doesNotMatch(r.text, /Bike ride/));
  // Changing the manual/watch preference has no effect on Strava.
  await post(b, '/community/sharing', {});
  await a.get('/community').expect(/Renamed cliff run/);
  run.visibility = 'followers_only';
  await poll(2);
  await request(app)
    .get('/api/map/' + map_key + '.png')
    .expect(404);
  await a.get('/community').expect((r) => assert.doesNotMatch(r.text, /Renamed cliff run/));
  run.visibility = 'everyone';
  await post(b, '/strava/sync');
  await a.get('/community').expect(/Renamed cliff run/);
  activityList = [];
  await poll(2);
  await a.get('/community').expect((r) => assert.doesNotMatch(r.text, /Renamed cliff run/));
  await post(b, '/strava/disconnect');
});

test('weekly messages match the Strava-Sync header, window, numbered podium and fallback', () => {
  const window = { start: new Date('2027-03-22T08:00:00Z'), end: new Date('2027-03-29T07:00:00Z') };
  const period = '22 Mar 2027, 09:00–29 Mar 2027, 09:00 Europe/Berlin';
  const ranking = ['Alex Brown', 'Sam', 'Pat', 'Jo'].map((name, i) => ({
    name,
    meters: 12500 - i * 1000,
    runs: 4 - i,
  }));
  const { text, blocks } = recap({ ...window, ranking });
  assert.equal(
    text,
    [
      ':trophy: *Weekly running leaderboard*',
      '_Window: ' + period + '_',
      '1. Alex B. 🥇 — 12.50 km (4 runs)',
      '2. Sam 🥈 — 11.50 km (3 runs)',
      '3. Pat 🥉 — 10.50 km (2 runs)',
      '4. Jo — 9.50 km (1 run)',
    ].join('\n'),
  );
  assert.deepEqual(blocks.slice(0, 2), [
    { type: 'header', text: { type: 'plain_text', text: 'Weekly running leaderboard' } },
    { type: 'context', elements: [{ type: 'mrkdwn', text: '*Window:* ' + period }] },
  ]);
  const list = JSON.parse(JSON.stringify(blocks[2]));
  assert.equal(list.type, 'rich_text');
  assert.equal(list.elements[0].elements.length, 3);
  assert.deepEqual(list.elements[0].elements[0], {
    type: 'rich_text_section',
    elements: [
      { type: 'text', text: 'Alex B.' },
      { type: 'text', text: ' ' },
      { type: 'emoji', name: 'first_place_medal' },
      { type: 'text', text: ' — 12.50 km (4 runs)' },
    ],
  });
  assert.deepEqual(list.elements[1], {
    type: 'rich_text_list',
    style: 'ordered',
    offset: 3,
    elements: [
      {
        type: 'rich_text_section',
        elements: [
          { type: 'text', text: 'Jo' },
          { type: 'text', text: ' — 9.50 km (1 run)' },
        ],
      },
    ],
  });
  assert.deepEqual(recap({ ...window, ranking: [] }).blocks[2], {
    type: 'section',
    text: { type: 'mrkdwn', text: 'No runs were recorded in this window.' },
  });
});

test('admins can publish a fresh weekly preview once, then explicitly republish', async (t) => {
  const path = '/admin/tracker/slack/leaderboard';
  const { week } = await leaders();
  const key = 'week-' + week;
  const saved = { ...process.env };
  t.after(async () => {
    process.env = saved;
    await rows("DELETE FROM activities WHERE source_id='publish-fixture'");
    await rows('DELETE FROM tracker_deliveries WHERE key LIKE $1', [key + '%']);
    await rows('UPDATE slack_settings SET enabled=true,post_after=NULL');
  });
  await post(c, '/community/sharing', { slack: 'C1' });
  await rows(
    `INSERT INTO activities(athlete,day,kind,meters,seconds,shared,source_id)
     VALUES (3,$1,'run',7000,2100,true,'publish-fixture')`,
    [add(week, -2)],
  );
  const messages: unknown[] = [];
  let timeout = false;
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    assert.equal(url, 'https://slack.com/api/chat.postMessage');
    messages.push(JSON.parse(String(options.body)));
    if (timeout) throw Error('timeout');
    return Response.json({ ok: true });
  });
  const preview = async () => {
    const page = await a.get('/admin/tracker').expect(200);
    return { version: page.text.match(/name="version" value="([a-f0-9]+)"/)![1] };
  };
  const stale = await preview();
  await post(b, path, stale, 403);
  await a.post(path).type('form').send(stale).expect(403);
  await post(a, path, {}, 400);
  await rows('UPDATE slack_settings SET enabled=false');
  await post(a, path, stale);
  await a.get('/admin/tracker').expect(/Turn on Slack sync to publish/);
  await rows('UPDATE slack_settings SET enabled=true,post_after=$1', [now]);
  await post(a, path, stale);
  await a.get('/admin/tracker').expect(/no shared runs to publish/);
  await rows('UPDATE slack_settings SET post_after=NULL');
  delete process.env.SLACK_BOT_TOKEN;
  await post(a, path, stale);
  process.env.SLACK_BOT_TOKEN = saved.SLACK_BOT_TOKEN;
  await rows("UPDATE activities SET meters=7500 WHERE source_id='publish-fixture'");
  await post(a, path, stale);
  await a.get('/admin/tracker').expect(/Review the updated preview/);
  assert.equal(messages.length, 0);
  const first = await preview();
  const result = await post(a, path, { ...first, channel: 'C2', text: 'Ignore me' });
  assert.equal(result.headers.location, '/admin/tracker#weekly-slack');
  await a
    .get('/admin/tracker')
    .expect(/Leaderboard published to #running/)
    .expect(/Publish again/);
  await post(a, path, first);
  const expected = { channel: 'C1', ...recap(await leaders(true, true)), unfurl_links: false };
  assert.deepEqual(messages, [expected]);
  assert.deepEqual(await rows('SELECT sent FROM tracker_deliveries WHERE key=$1', [key]), [{ sent: true }]);
  const again = await preview();
  await Promise.all([post(a, path, again), post(a, path, again)]);
  assert.deepEqual(messages, [expected, expected]);
  timeout = true;
  const retry = await preview();
  await post(a, path, retry);
  await a.get('/admin/tracker').expect(/Delivery could not be confirmed/);
  await post(a, path, retry);
  assert.equal(messages.length, 3);
  await rows("UPDATE tracker_deliveries SET claimed=claimed-interval '31 seconds' WHERE key LIKE $1", [
    key + '%',
  ]);
  await a.get('/admin/tracker').expect(/could not confirm the last delivery/);
});

test('weekly recap respects Berlin DST, delivery claims and scheduler authentication', async (t) => {
  const spring = await leaders(true, true, new Date('2027-03-29T07:00:00Z'));
  assert.equal(spring.week, '2027-03-29');
  assert.equal(spring.end.getTime() - spring.start.getTime(), 167 * 3600000);
  const current = await leaders();
  await post(c, '/activities', {
    day: add(current.week, -4),
    kind: 'run',
    meters: 18000,
    seconds: 6300,
    shared: 'yes',
  });
  await post(c, '/community/sharing', { slack: 'C1' });
  // Resuming on Sunday includes Thursday's run, but resuming at the Monday boundary skips that week.
  await rows('UPDATE slack_settings SET sync_start=$1', [current.start]);
  assert.deepEqual((await leaders(true, true)).ranking, []);
  await rows("UPDATE slack_settings SET sync_start=sync_start-interval '12 hours'");
  assert.ok((await leaders(true, true)).ranking.some((r) => r.name === 'Jo' && r.meters >= 18000));
  let count = 0;
  t.mock.method(globalThis, 'fetch', async (_url: string, options: RequestInit) => {
    count++;
    const sent = JSON.parse(String(options.body));
    assert.equal(sent.blocks[0].type, 'header');
    assert.match(sent.text, /^:trophy: \*Weekly running leaderboard\*\n_Window:/);
    assert.match(sent.text, /Jo .*18\.00 km/);
    assert.equal(sent.mrkdwn, undefined);
    return Response.json({ ok: true });
  });
  await request(app).post('/api/scheduler/sync').expect(403);
  process.env.NODE_ENV = 'production';
  process.env.SCHEDULER_TOKEN = 'x'.repeat(32);
  await request(app).post('/api/scheduler/sync').expect(401);
  await post(a, '/admin/tracker/slack', { enabled: 'off' });
  const paused = await request(app)
    .post('/api/scheduler/sync')
    .set('Authorization', 'Bearer ' + process.env.SCHEDULER_TOKEN)
    .expect(200);
  assert.equal(paused.body.weekly, false);
  assert.equal(count, 0);
  await post(a, '/admin/tracker/slack', { enabled: 'on' });
  await post(a, '/admin/tracker/slack/date', { after: now });
  assert.deepEqual((await leaders(true, true)).ranking, []);
  assert.ok((await leaders(false, true)).ranking.some((r) => r.name === 'Jo'));
  await rows("UPDATE tracker_sync_log SET recorded_at=now()-interval '16 minutes' WHERE kind='automatic'");
  const filtered = await request(app)
    .post('/api/scheduler/sync')
    .set('Authorization', 'Bearer ' + process.env.SCHEDULER_TOKEN)
    .expect(200);
  assert.equal(filtered.body.weekly, false);
  assert.equal(filtered.body.checked, 0);
  assert.equal(count, 0);
  await post(a, '/admin/tracker/slack/date', { clear: 'yes' });
  await rows("UPDATE tracker_sync_log SET recorded_at=now()-interval '16 minutes' WHERE kind='automatic'");
  const result = await request(app)
    .post('/api/scheduler/sync')
    .set('Authorization', 'Bearer ' + process.env.SCHEDULER_TOKEN)
    .expect(200);
  assert.equal(result.body.weekly, true);
  assert.equal((await poll()).status, 'not-due');
  await rows("UPDATE tracker_sync_log SET recorded_at=now()-interval '16 minutes' WHERE kind='automatic'");
  assert.equal((await poll()).weekly, false);
  assert.equal(count, 1);
  await rows('UPDATE slack_settings SET sync_start=NULL');
  process.env.NODE_ENV = 'test';
});

test('unconfirmed Slack deliveries stay claimed after a timeout', async (t) => {
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    requests++;
    throw Error('timed out');
  });
  await post(c, '/activities', { day: now, kind: 'long', meters: 14000, seconds: 5100, shared: 'yes' });
  assert.equal((await poll(2)).status, 'failed');
  assert.equal((await poll(2)).posted, 0);
  assert.equal(requests, 1);
  assert.equal((await rows('SELECT key FROM tracker_deliveries WHERE NOT sent')).length, 1);
});

test('imported runners sync without a login and only their verified Strava account can link them', async (t) => {
  const saved = { ...process.env };
  t.after(() => {
    process.env = saved;
  });
  const { stravaAccount, seal } = await import('../lib/strava');
  Object.assign(process.env, {
    STRAVA_CLIENT_ID: 'test',
    STRAVA_COMPARISON_AGREEMENT: 'approved',
    STRAVA_CLIENT_SECRET: 'fixture',
    STRAVA_TOKEN_KEY: Buffer.alloc(32, 7).toString('base64'),
    SLACK_CHANNEL_ID: 'C1',
    SLACK_BOT_TOKEN: 'fixture-secret',
  });
  const [{ id }] = await rows("INSERT INTO athletes(name) VALUES('Imported') RETURNING id");
  const pair = { access_token: 'access', refresh_token: 'refresh', expires_at: Date.now() / 1000 + 7200 };
  const account = stravaAccount('5678');
  await rows(
    "INSERT INTO connections(athlete,account,credentials,imported_at) VALUES($1,$2,$3,now()-interval '2 hours')",
    [id, account, seal(id, pair)],
  );
  const first = {
    id: 871,
    distance: 3000,
    moving_time: 900,
    elapsed_time: 1000,
    start_date: new Date(Date.now() - 3 * 3600000).toISOString(),
    sport_type: 'Run',
    visibility: 'everyone',
    name: 'Before migration',
  };
  const second = {
    ...first,
    id: 872,
    name: 'After migration',
    start_date: new Date(Date.now() - 3600000).toISOString(),
  };
  const previous = await leaders(false, true, new Date(Date.now() - 2 * 3600000));
  const history = { ...first, id: 873, start_date: new Date(previous.start.getTime() + 1000).toISOString() };
  const posts: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    if (url.endsWith('/oauth/token')) return Response.json({ ...pair, athlete: { id: 5678 } });
    if (url.endsWith('chat.postMessage')) {
      posts.push(String(options.body));
      return Response.json({ ok: true });
    }
    return Response.json(url.includes('page=1&') ? [first, second, history] : []);
  });
  const sameName = request.agent(app);
  await login(sameName, 'Imported');
  const [{ id: other }] = await rows("SELECT id FROM athletes WHERE google_sub='Imported'");
  assert.notEqual(other, id);
  assert.equal((await rows('SELECT athlete FROM connections WHERE account=$1', [account]))[0].athlete, id);
  await poll(30);
  assert.equal(posts.filter((m) => /Before migration/.test(m)).length, 0);
  assert.equal(posts.filter((m) => /After migration/.test(m)).length, 1);
  const midweek = new Date(previous.start.getTime() + 86400000);
  assert.ok((await leaders(false, false, midweek)).ranking.some((r) => r.name === 'Imported'));
  assert.ok(!(await leaders(true, false, midweek)).ranking.some((r) => r.name === 'Imported'));
  const [{ cache_id }] = await rows("SELECT cache_id FROM strava_cache WHERE external_id='871'");
  async function connect(agent: typeof a, status: number) {
    const start = await post(agent, '/strava/connect', { comparison: 'yes', from: 'coach' });
    const callback = await agent
      .get('/strava/callback')
      .query({
        state: new URL(start.headers.location).searchParams.get('state'),
        code: 'code',
        scope: 'activity:read',
      })
      .expect(status);
    if (status === 303) assert.equal(callback.headers.location, '/coach');
  }
  await a.get('/coach').expect(/Connect with Strava for training/);
  await connect(a, 303);
  await a.get('/coach').expect(/3 runs in your training log/);
  const [linked] = await rows('SELECT athlete FROM connections WHERE account=$1', [account]);
  assert.equal(linked.athlete, 1);
  assert.equal((await rows('SELECT id FROM athletes WHERE id=$1', [id])).length, 0);
  assert.equal((await rows('SELECT athlete FROM strava_cache WHERE cache_id=$1', [cache_id]))[0].athlete, 1);
  assert.equal((await rows('SELECT count(*)::int AS n FROM tracker_deliveries WHERE athlete=1'))[0].n, 1);
  await connect(sameName, 409);
  assert.equal((await poll(30)).posted, 0);
});

test('Slack route PNG uploads stay inside one formatted post when the web app is local', async (t) => {
  const saved = { ...process.env };
  t.after(() => {
    process.env = saved;
  });
  delete process.env.SLACK_MAP_BASE_URL;
  delete process.env.REPLIT_DOMAINS;
  delete process.env.REPLIT_DEV_DOMAIN;
  process.env.APP_URL = 'http://localhost:4000';
  assert.equal(mapOrigin(), undefined);
  assert.equal(
    mapOrigin({ REPLIT_DOMAINS: 'runs.example.com,other.example.com' }),
    'https://runs.example.com',
  );
  assert.equal(mapOrigin({ APP_URL: 'https://stride.example.com/' }), 'https://stride.example.com');
  const run = {
    key: 'strava-999',
    athlete: 5,
    name: 'Alex Stone',
    title: 'Sunrise',
    sport: 'Run',
    day: '2026-03-19',
    started: new Date('2026-03-19T13:02:55Z'),
    finished: null,
    meters: 10000,
    seconds: 3661,
    elevation: 0,
    external_id: '999',
    map_key: 'key',
    slack: true,
    route: '_p~iF~ps|U_ulLnnqC_mqNvxq`@',
  };
  const calls: string[] = [];
  const posts: any[] = [];
  const tile = await sharp({ create: { width: 256, height: 256, channels: 3, background: '#abcd12' } })
    .png()
    .toBuffer();
  let length = 0,
    uploaded: Uint8Array | undefined;
  let missing = false;
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    if (url.startsWith('https://tile.openstreetmap.org/')) return new Response(new Uint8Array(tile));
    calls.push(url);
    if (url.endsWith('files.getUploadURLExternal')) {
      if (missing) return Response.json({ ok: false, error: 'missing_scope' });
      length = Number((options.body as URLSearchParams).get('length'));
      return Response.json({
        ok: true,
        file_id: 'F0123456789',
        upload_url: 'https://files.slack.com/upload/v1/test',
      });
    }
    if (url.startsWith('https://files.slack.com/')) {
      assert.equal(new Headers(options.headers).has('Authorization'), false);
      uploaded = options.body as Uint8Array;
      return new Response('OK');
    }
    if (url.endsWith('files.completeUploadExternal')) {
      const body = options.body as URLSearchParams;
      assert.equal(body.has('channel_id'), false);
      assert.equal(JSON.parse(body.get('files')!)[0].id, 'F0123456789');
      return Response.json({ ok: true });
    }
    assert.equal(url, 'https://slack.com/api/chat.postMessage');
    posts.push(JSON.parse(String(options.body)));
    return Response.json({ ok: true });
  });
  await postActivity('fake', 'C1', run);
  assert.equal(calls.length, 4);
  assert.ok(uploaded && uploaded.length === length);
  const { data, info } = await sharp(uploaded).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  assert.deepEqual([info.width, info.height], [384, 240]);
  assert.deepEqual([...data.subarray(0, 3)], [171, 205, 18]);
  assert.ok(data.includes(Buffer.from([252, 76, 2])));
  assert.equal(posts.length, 1);
  assert.deepEqual(posts[0].blocks[2], {
    type: 'image',
    slack_file: { id: 'F0123456789' },
    alt_text: 'Route map for Sunrise',
  });
  assert.match(
    posts[0].text,
    /Alex S\. just logged a run: Sunrise — 10.00 km \| 1h 1m 1s \| 6:06 \/km \| <!date/,
  );
  assert.doesNotMatch(posts[0].text, /elevation/);
  missing = true;
  await postActivity('fake', 'C1', run);
  assert.deepEqual(
    posts[1].blocks.map((b: any) => b.type),
    ['section', 'context', 'context'],
  );
  const short = activityMessage({ ...run, meters: 99, seconds: 40, map_key: null, title: '<@U123> & test' });
  assert.equal(short.blocks.length, 3);
  assert.match(short.text, /&lt;@U123&gt; &amp; test — 0.10 km \| 40s/);
  assert.doesNotMatch(short.text, /\/km|<@U123>/);
});

test('personal totals start at local calendar boundaries', () => {
  const ranges = totalsPeriods('2025-01-01');
  assert.equal(ranges.week.from, '2024-12-30');
  assert.equal(ranges.month.from, '2025-01-01');
  assert.equal(ranges.year.from, '2025-01-01');
  assert.equal(totalsPeriods('2024-02-29').month.from, '2024-02-01');
  assert.equal(totalsPeriods('2024-03-04').week.from, '2024-03-04');
  assert.equal(totalsPeriods('2024-03-04').year.from, '2024-01-01');
});

test('personal totals include both endpoints and count each import once', async () => {
  const [{ id }] = await rows("INSERT INTO athletes(name) VALUES('Totals') RETURNING id");
  await rows("INSERT INTO connections(athlete,account,credentials) VALUES($1,'totals','fixture')", [id]);
  await rows(
    `INSERT INTO activities(athlete,day,kind,meters,seconds,source_id,excluded) VALUES
    ($1,$2::date-6,'run',5000,1500,'watch',false),
    ($1,$2::date-7,'run',1000,300,null,false),
    ($1,$2::date+1,'run',9000,2000,null,false),
    ($1,$2,'run',3000,1200,null,true)`,
    [id, now],
  );
  await rows(
    `INSERT INTO strava_cache(athlete,external_id,day,meters,seconds,sport,expires) VALUES
    ($1,'duplicate',$2::date-6,5000,1500,'Run',now()+interval '1 hour'),
    ($1,'repeat',$2::date-6,5000,1500,'Run',now()+interval '1 hour'),
    ($1,'trail',$2,2000,800,'TrailRun',now()+interval '1 hour'),
    ($1,'ride',$2,20000,3200,'Ride',now()+interval '1 hour'),
    ($1,'expired',$2,7000,2500,'Run',now()-interval '1 hour')`,
    [id, now],
  );
  assert.deepEqual(await personalTotals(id, now), {
    selected: { runs: 3, meters: 12000, seconds: 3800 },
    total: { runs: 4, meters: 13000, seconds: 4100 },
  });
  assert.deepEqual(await personalTotals(id, now, add(now, -7), add(now, -6)), {
    selected: { runs: 3, meters: 11000, seconds: 3300 },
    total: { runs: 4, meters: 13000, seconds: 4100 },
  });
  assert.deepEqual((await personalTotals(id, now, add(now, -5), add(now, -1))).selected, {
    runs: 0,
    meters: 0,
    seconds: 0,
  });
});
