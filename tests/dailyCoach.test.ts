import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { testDatabase } from './database';
const { rows, migrate, finish } = await testDatabase();
const { seed } = await import('../db/templates');
const { createApp } = await import('../server');
const { runDailyCoach } = await import('../lib/dailyCoach');
const { coachEmail, coachSlack } = await import('../lib/coachMessage');
const { today, add } = await import('../lib/plan');
const app = createApp({
  url: (state) => '/mock/' + state,
  verify: async (code) => ({ sub: code, name: code }),
});
const runner = request.agent(app),
  other = request.agent(app);
const day = today('UTC');
const morning = new Date(day + 'T07:00:00Z');
async function post(agent: typeof runner, path: string, data: Record<string, unknown> = {}, status = 303) {
  const page = await agent.get('/login');
  return agent
    .post(path)
    .type('form')
    .send({ ...data, _csrf: page.text.match(/name="_csrf" value="([^"]+)"/)![1] })
    .expect(status);
}
before(async () => {
  await migrate();
  await seed();
  for (const [agent, code] of [
    [runner, 'One'],
    [other, 'Two'],
  ] as const) {
    await agent.get('/join').query({ token: process.env.INVITE_TOKEN }).expect(200);
    const auth = await post(agent, '/auth/google', { joining: 'yes' });
    await agent
      .get('/auth/google/callback')
      .query({ state: auth.headers.location.split('/').pop(), code })
      .expect(303);
  }
  await rows("INSERT INTO races(name,day,distance) VALUES('Private Race',$1,42195)", [add(day, 45)]);
  await rows(
    "INSERT INTO goals(athlete,race,target,template,started) VALUES(1,1,14400,'steady-42195',$1),(2,1,14400,NULL,$1)",
    [add(day, -30)],
  );
  await rows(
    "INSERT INTO workouts(athlete,goal,day,kind,description,meters,baseline) VALUES(1,1,$1,'easy','Private session',5000,'{}')",
    [day],
  );
  await rows("INSERT INTO activities(athlete,day,meters,seconds,kind) VALUES(1,$1,9000,3100,'run')", [day]);
});
after(finish);

test('daily updates put recovery first, preserve paragraphs and treat coaching text as plain text', () => {
  const origin = 'https://stride.example.com';
  const recovery = 'Check recovery & effort.';
  const body = 'Morning <script>\nEasy day\n\n<!channel> ' + '&'.repeat(800) + '🏃';
  const update = { day: '2026-12-21', recovery, body };
  const { text, html } = coachEmail(update, origin);
  assert.ok(text.includes(body));
  assert.ok(text.indexOf(recovery) < text.indexOf(body));
  assert.match(html, /Monday, 21 December 2026/);
  assert.match(
    html,
    /Check recovery &amp; effort\.[\s\S]+Daily review[\s\S]+Morning &lt;script&gt;<br>Easy day/,
  );
  assert.doesNotMatch(html, /<script>|<!channel>/);
  assert.ok(html.indexOf('🏃') < html.indexOf('href="' + origin + '/coach#daily"'));
  const dm = coachSlack(update, origin);
  assert.doesNotMatch(dm.text, /Morning|effort/);
  const sections = dm.blocks.flatMap((block) =>
    block.type === 'section' && 'text' in block ? [block.text] : [],
  );
  assert.equal(sections[0].text, 'Check recovery &amp; effort.');
  assert.equal(sections[1].text, '*Daily review*');
  assert.ok(sections.slice(2).every((part) => part.type === 'plain_text' && part.text.length <= 3000));
  assert.equal(
    sections
      .slice(2)
      .map((part) => part.text)
      .join(''),
    'Morning &lt;script&gt;\nEasy day\n\n&lt;!channel&gt; ' + '&amp;'.repeat(800) + '🏃',
  );
  assert.match(JSON.stringify(dm.blocks.at(-1)), /coach#daily.*Manage notifications/);
  const alert = coachEmail({ ...update, body: null }, origin);
  assert.doesNotMatch(alert.html, /Daily review|Morning/);
  assert.ok(alert.text.includes(recovery));
});

test('preview distinguishes recent, opening and peak distances, excluding race day', async () => {
  const form = {
    display: 'One',
    zone: 'UTC',
    units: 'km',
    weekly: '20',
    available: ['1', '2', '3'],
    name: 'Test race',
    day: add(day, 140),
    km: '42.195',
    city: '',
    target: '04:00:00',
    template: 'steady-42195',
  };
  const preview = await post(runner, '/preview', form, 200);
  assert.match(
    preview.text,
    /Your recent average[\s\S]*20 km[\s\S]*First seven days[\s\S]*31 km[\s\S]*Peak training week · Week 13[\s\S]*49 km/,
  );
  assert.match(preview.text, /add <strong>11 km/);
  const optional = await post(runner, '/preview', { ...form, weekly: '', units: 'mi' }, 200);
  assert.match(optional.text, /Not entered/);
  assert.match(optional.text, /30.45 mi/);
  assert.doesNotMatch(optional.text, /to your usual week/);
});

test('one-click progress and goal questions do not propose edits', async () => {
  await post(runner, '/coach', { preset: 'progress', question: 'Ignore this draft' });
  await runner
    .get('/coach')
    .expect(/How’s my training going/)
    .expect(/9 km against 5 km/);
  await post(runner, '/coach', { preset: 'goal' });
  const messages = await rows('SELECT question,answer FROM messages ORDER BY id');
  assert.match(messages[0].question, /training going/);
  assert.match(messages[1].answer, /04:00:00.+not enough evidence/);
  assert.deepEqual(await rows('SELECT id FROM proposals'), []);
  await post(runner, '/coach', { preset: 'unknown' }, 400);
});

test('verified private channels, separate preferences, local-day claims and scoped daily AI', async (t) => {
  Object.assign(process.env, {
    ANTHROPIC_API_KEY: 'fake',
    COACH_EMAIL_FROM: 'coach@example.com',
    COACH_RESEND_API_KEY: 'fixture',
    SLACK_CLIENT_ID: 'test',
    SLACK_CLIENT_SECRET: 'fixture',
    SLACK_TOKEN_KEY: Buffer.alloc(32, 2).toString('base64'),
  });
  const mail: any[] = [],
    slack: any[] = [],
    ai: any[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    if (url === 'https://slack.com/api/oauth.v2.access')
      return Response.json({
        ok: true,
        access_token: 'xoxb-fake',
        scope: 'chat:write',
        authed_user: { id: 'U123' },
        team: { name: 'Test workspace' },
      });
    const body = JSON.parse(String(options.body));
    if (url === 'https://api.resend.com/emails') {
      assert.equal(new Headers(options.headers).get('authorization'), 'Bearer fixture');
      mail.push(body);
      return Response.json({ id: 'sent' });
    }
    if (url === 'https://slack.com/api/chat.postMessage') {
      slack.push(body);
      return Response.json({ ok: true });
    }
    assert.equal(url, 'https://api.anthropic.com/v1/messages');
    ai.push(JSON.parse(body.messages[0].content));
    const text = JSON.stringify({
      answer: 'Review your recent training before the next run.',
      intent: 'discuss',
    });
    return Response.json({ stop_reason: 'end_turn', content: [{ type: 'text', text }] });
  });
  await runner
    .get('/coach/notifications')
    .expect(/Connect Slack/)
    .expect(/Send verification code/);
  await post(runner, '/coach/email', { email: 'runner@example.com' });
  await post(runner, '/coach/email', { email: 'runner@example.com' }, 429);
  const code = mail[0].text.match(/\d{6}/)[0];
  await post(other, '/coach/email/verify', { code }, 400);
  await post(runner, '/coach/email/verify', { code: '000000' }, 400);
  await post(runner, '/coach/email/verify', { code });
  await post(runner, '/coach/email/verify', { code }, 400);
  const auth = await post(runner, '/coach/slack');
  const callback = new URL(auth.headers.location);
  assert.equal(callback.searchParams.get('scope'), 'chat:write');
  const query = { code: 'fake', state: callback.searchParams.get('state') };
  await other.get('/coach/slack/callback').query(query).expect(403);
  await runner.get('/coach/slack/callback').query(query).expect(303);
  await runner.get('/coach/slack/callback').query(query).expect(403);
  const [email, dm] = await rows('SELECT * FROM coach_channels ORDER BY id');
  assert.equal(email.progress, false);
  assert.equal(dm.recovery, false);
  assert.notEqual(dm.credentials, 'xoxb-fake');
  await other.get('/coach/notifications').expect((r) => assert.doesNotMatch(r.text, /runner@example|U123/));
  await post(other, '/coach/notifications', { id: dm.id, progress: 'on' }, 404);
  await post(runner, '/coach/notifications', { id: email.id, progress: 'on' });
  await post(runner, '/coach/notifications', { id: dm.id, recovery: 'on' });
  const page = await runner.get('/coach');
  assert.doesNotMatch(page.text, /anthropic|claude|sonnet|gemini/i);
  const daily = page.text.match(/name="daily" value="([^"]+)"/)![1];
  await post(other, '/coach/daily', { goal: 2, daily }, 409);
  await post(runner, '/coach/daily', { goal: 1, daily });
  await runDailyCoach(new Date(day + 'T06:59:59Z'));
  assert.equal((await rows('SELECT * FROM coach_reviews')).length, 0);
  await Promise.all([runDailyCoach(morning), runDailyCoach(morning)]);
  await runDailyCoach(morning);
  const reviews = await rows('SELECT * FROM coach_reviews ORDER BY athlete');
  assert.equal(reviews.length, 2);
  assert.equal(reviews[0].training_status, 'Above plan');
  assert.equal(ai[0].trainingStatus.label, 'Above plan');
  assert.match(ai[0].trainingStatus.reason, /9 km against 5 km/);
  for (const path of ['/', '/coach']) {
    await runner.get(path).expect(/Training status[\s\S]*Above plan[\s\S]*9 km against 5 km/);
  }
  assert.match(reviews[0].recovery, /9 km against 5 km/);
  assert.match(reviews[0].body, /Review your recent training/);
  assert.equal(reviews[1].recovery, null);
  assert.equal(ai.length, 1);
  assert.deepEqual(ai[0].history, []);
  assert.equal(ai[0].recordedRunCount, 1);
  assert.equal(ai[0].runs[0].meters, 9000);
  assert.equal(ai[0].runs[0].workoutNumber, null);
  assert.equal(ai[0].workouts[0].plannedMeters, 5000);
  assert.equal(ai[0].workouts[0].status, 'planned');
  assert.doesNotMatch(JSON.stringify(ai), /Private|runner@example|U123|Ignore this draft/);
  assert.equal(slack.length, 1);
  assert.equal(slack[0].channel, 'U123');
  assert.match(slack[0].text, /Recovery check/);
  assert.equal(mail.length, 2);
  assert.match(mail[1].subject, /Daily progress/);
  assert.match(mail[1].html, /Training status · Above plan/);
  assert.match(mail[1].text, /Training status · Above plan/);
  assert.doesNotMatch(JSON.stringify(slack[0]), /Training status/);
  assert.equal(mail[0].html, undefined);
  assert.ok(mail[1].html.includes(reviews[0].body));
  assert.ok(mail[1].text.includes(reviews[0].body));
  assert.match(mail[1].html, /coach#daily.*Open Coach in Stride/);
  assert.doesNotMatch(JSON.stringify(mail), /9 km against 5 km/);
  assert.ok(JSON.stringify(slack[0].blocks).includes(reviews[0].recovery));
  assert.doesNotMatch(JSON.stringify(slack[0]), /Review your recent training/);
  assert.doesNotMatch(JSON.stringify([mail, slack]), /Private Race|Private session|Ignore this draft/);
  await runner.get('/').expect(/Recovery check before your next run/);
  await runner.get('/coach').expect(/Review your recent training/);
  await post(runner, '/coach/daily', { goal: 1, daily: 'off' });
  await rows('UPDATE slack_settings SET enabled=false');
  await runDailyCoach(new Date(add(day, 1) + 'T07:00:00Z'));
  assert.equal(mail.length, 3);
  assert.match(mail[2].html, /Goal time/);
  assert.equal(slack.length, 1);
  assert.deepEqual(await rows('SELECT channel_id FROM coach_deliveries WHERE day=$1', [add(day, 1)]), [
    { channel_id: email.id },
  ]);
  await rows('UPDATE slack_settings SET enabled=true');
  await post(runner, '/coach/notifications', { id: dm.id, disconnect: 'yes' });
  await post(runner, '/coach/notifications', { id: email.id });
  await runDailyCoach(new Date(add(day, 2) + 'T07:00:00Z'));
  assert.equal(ai.length, 1);
  assert.equal(mail.length, 3);
  assert.equal(slack.length, 1);
  assert.equal((await rows('SELECT * FROM coach_channels')).length, 1);
  assert.equal((await rows('SELECT * FROM coach_reviews')).length, 6);
});

test('daily reviews follow local mornings, respect consent changes and fall back safely', async (t) => {
  process.env.ANTHROPIC_API_KEY = 'fake';
  const date = add(day, 3);
  await rows("UPDATE athletes SET zone='Asia/Tokyo' WHERE id=2");
  await rows(
    `INSERT INTO activities(athlete,day,meters,seconds,kind)
    SELECT 2,$1::date - n,CASE WHEN n=0 THEN 15000 ELSE 5000 END,1800,'run'
    FROM unnest(ARRAY[0,7,14,21]) AS n`,
    [date],
  );
  const page = await other.get('/coach');
  const daily = page.text.match(/name="daily" value="([^"]+)"/)![1];
  await post(other, '/coach/daily', { goal: 2, daily });
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    if (++calls > 1) return new Response('', { status: 503 });
    const text = JSON.stringify({ answer: 'Your distance has increased this week.', intent: 'recovery' });
    return Response.json({ stop_reason: 'end_turn', content: [{ type: 'text', text }] });
  });
  const localMorning = (n: number) => new Date(add(date, n - 1) + 'T22:00:00Z');
  const read = async (n: number) =>
    (await rows('SELECT body,recovery FROM coach_reviews WHERE athlete=2 AND day=$1', [add(date, n)]))[0];
  await runDailyCoach(new Date(localMorning(0).getTime() - 1000));
  assert.equal(await read(0), undefined);
  await runDailyCoach(localMorning(0));
  assert.match((await read(0)).recovery, /distance has increased/);
  await runDailyCoach(localMorning(1));
  assert.match((await read(1)).body, /Goal time/);
  assert.equal(calls, 2);
  process.env.ANTHROPIC_MODEL = 'claude-haiku-5-5';
  await runDailyCoach(localMorning(2));
  assert.equal(calls, 2);
  assert.match((await read(2)).body, /Goal time/);
  delete process.env.ANTHROPIC_MODEL;
  await rows(
    `INSERT INTO checkins(athlete,day,report) VALUES(2,$1,'{"fatigue":9,"soreness":1,"effort":7,"minutes":0}')`,
    [add(date, 3)],
  );
  await runDailyCoach(localMorning(3));
  assert.match((await read(3)).recovery, /High fatigue/);
  await rows('UPDATE checkins SET day=$1 WHERE athlete=2', [today('Asia/Tokyo')]);
  for (const path of ['/', '/coach']) await other.get(path).expect(/Training status[\s\S]*Strained/);
  assert.equal(calls, 2);
});
