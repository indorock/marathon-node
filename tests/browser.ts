import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { testDatabase } from './database';
const { migrate, rows, finish } = await testDatabase();
const { signature } = await import('../lib/races');
const { seed } = await import('../db/templates');
const { createApp } = await import('../server');
const { google } = await import('../lib/auth');
const { today, add } = await import('../lib/plan');
await migrate();
await seed();

process.env.ADMIN_GOOGLE_SUBS = 'fixture-1';
process.env.ANTHROPIC_API_KEY = 'fixture-claude';
process.env.GEMINI_API_KEY = 'fixture-google';
process.env.SLACK_CLIENT_ID = 'fixture';
process.env.SLACK_CLIENT_SECRET = 'fixture-secret';
process.env.SLACK_TOKEN_KEY = Buffer.alloc(32, 2).toString('base64');
process.env.RESEND_API_KEY = 'fixture-resend';
process.env.COACH_EMAIL_FROM = 'test@example.com';
process.env.GOOGLE_CLIENT_ID = 'fixture-client';
process.env.GOOGLE_CLIENT_SECRET = 'fixture-secret';
process.env.STRAVA_CLIENT_ID = '123';
process.env.STRAVA_COMPARISON_AGREEMENT = 'approved';
process.env.STRAVA_CLIENT_SECRET = 'fixture-strava';
process.env.STRAVA_TOKEN_KEY = Buffer.alloc(32, 1).toString('base64');
let sub = 0;
const server = createApp({
  url: google.url,
  verify: async () => ({ sub: 'fixture-' + ++sub, name: 'Runner ' + sub }),
}).listen(0, '127.0.0.1');
const browser = await chromium.launch();
try {
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const baseURL = 'http://127.0.0.1:' + address.port;
  const errors: string[] = [];
  const pages = [];
  for (const width of [390, 1280]) {
    const context = await browser.newContext({
      baseURL,
      viewport: { width, height: 900 },
      timezoneId: 'Europe/Berlin',
    });
    const page = await context.newPage();
    pages.push(page);
    page.setDefaultTimeout(5000);
    page.setDefaultNavigationTimeout(15000);
    page.on('pageerror', (err) => errors.push(err.message));
    // Intercept the external request after Chromium has enforced CSP on the 303.
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Fetch.enable', { patterns: [{ urlPattern: 'https://*', resourceType: 'Document' }] });
    cdp.on('Fetch.requestPaused', async ({ requestId }) => {
      await cdp.send('Fetch.fulfillRequest', {
        requestId,
        responseCode: 200,
        body: Buffer.from('OAuth provider fixture').toString('base64'),
      });
    });
    const race = {
      name: 'BMW Berlin Marathon',
      city: 'Berlin',
      day: add(today('Europe/Berlin'), 60),
      distance: 42195,
      provider_id: 'rv_fixture',
      source_url: 'https://getcoachsteve.com/races/berlin-marathon',
    };
    await page.route('**/races?*', (route) =>
      route.fulfill(
        width === 390
          ? { status: 503, json: [] }
          : { json: [{ ...race, signature: signature(race), tentative: true }] },
      ),
    );
    const login = await page.goto('/');
    assert.equal(await page.title(), 'Stride');
    await page.getByRole('link', { name: 'Stride', exact: true }).waitFor();
    await page.getByRole('heading', { name: 'Stride to race day' }).waitFor();
    for (const href of ['/favicon.svg', '/favicon.ico', '/apple-touch-icon.png']) {
      assert.equal(await page.locator('head link[href="' + href + '"]').count(), 1);
      const icon = await context.request.get(href);
      assert.ok(icon.ok() && icon.headers()['content-type'].startsWith('image/'));
    }
    if (process.env.PREVIEW_DIR)
      await page.screenshot({ path: process.env.PREVIEW_DIR + '/' + width + 'login.png' });
    assert.match(
      login!.headers()['content-security-policy'],
      /form-action 'self' https:\/\/accounts\.google\.com;/,
    );
    const click = async (name: string) => page.getByRole('button', { name, exact: true }).click();
    await page.goto('/join?token=' + process.env.INVITE_TOKEN);
    await page.getByRole('heading', { name: 'Join Stride' }).waitFor();
    assert.equal(new URL(page.url()).search, '');
    await click('Continue with Google');
    await page.waitForURL('https://accounts.google.com/o/oauth2/v2/auth?*');
    const params = new URL(page.url()).searchParams;
    const callback = new URL(params.get('redirect_uri')!);
    assert.equal(
      callback.href,
      new URL('/auth/google/callback', process.env.APP_URL || 'http://localhost:4000').href,
    );
    const state = params.get('state');
    assert.ok(state);
    await page.goto(callback.pathname + '?state=' + encodeURIComponent(state) + '&code=test');
    await page.waitForURL('**/activities#strava');
    await page.goto('/');
    await page.getByLabel('Race name').fill(width === 390 ? 'Berlin Marathon' : 'Berlin');
    if (width === 390) {
      await page.getByText('Search unavailable.', { exact: false }).waitFor();
      await page.getByLabel('Race date').fill(race.day);
      await page.getByLabel('City (optional)').fill('Berlin');
    } else {
      await page.getByRole('button', { name: /BMW Berlin Marathon.*provisional/ }).press('Enter');
      assert.equal(await page.getByLabel('Race date').inputValue(), race.day);
      assert.equal(await page.getByLabel('Race name').inputValue(), race.name);
      // Selecting a different plan must not silently change a race from lookup.
      const picker = page.getByRole('combobox', { name: 'Training plan', exact: true });
      await picker.selectOption('steady-10000');
      await page.getByRole('button', { name: 'Use 10 km as a manual race' }).waitFor();
      assert.equal(await page.getByLabel('Distance in km').inputValue(), '42.195');
      await picker.selectOption('steady-42195');
    }
    await page.getByLabel('Goal time').fill('04:00:00');
    await page.locator('[name=weekly]').fill('20');
    await page.getByLabel('Preferred units').selectOption('mi');
    assert.equal(await page.getByLabel('How far do you run each week? (mi)').inputValue(), '12.4');
    await page.getByLabel('Preferred units').selectOption('km');
    assert.equal(await page.locator('[name=weekly]').inputValue(), '20');
    await click('Preview schedule');
    await page.getByText(/Peak training week/).waitFor();
    await click('Activate goal');
    const remaining = page.getByLabel('60 days to go');
    await remaining.waitFor();
    assert.match(await page.title(), /Berlin Marathon · Stride$/);
    assert.match(await remaining.innerText(), /8 weeks & 4 days/i);
    const logo = page.getByRole('img', { name: width === 390 ? 'Berlin Marathon' : race.name, exact: true });
    await logo.waitFor();
    assert.ok(
      await logo.evaluate(
        (img: HTMLImageElement) =>
          img.naturalWidth === 512 &&
          Math.abs(img.parentElement!.clientHeight - (img.clientWidth * 308) / 512) < 1,
      ),
    );
    if (width === 1280) await page.getByText('Race details', { exact: true }).waitFor();
    await rows(
      `INSERT INTO coach_reviews(athlete,goal,day,body)
       SELECT athlete,g.id,$1,$2 FROM goals g JOIN athletes a ON a.id=g.athlete
       WHERE a.google_sub=$3 AND g.active`,
      [
        today('Europe/Berlin'),
        'You’ve built a steady rhythm this week. Keep your next run easy enough to hold a conversation.',
        'fixture-' + sub,
      ],
    );
    for (const path of ['/', '/activities', '/calendar', '/coach', '/settings', '/community']) {
      const response = await page.goto(path);
      assert.equal(response?.status(), 200, path);
      const policy = response!.headers()['content-security-policy'];
      if (path === '/' || path === '/coach') {
        await page.locator('.training-status .training-label strong').waitFor();
        assert.ok(await page.locator('.training-status p').innerText());
        if (path === '/coach') {
          const help = page.getByText('How is my status calculated?');
          await help.click();
          await page.getByText(/Within 15% counts/).waitFor();
          await help.click();
        }
      }
      if (path === '/activities') {
        assert.match(policy, /form-action 'self' https:\/\/www\.strava\.com;/);
        await click('Connect for log only');
        await page.waitForURL('https://www.strava.com/oauth/authorize?*');
        const stravaState = new URL(page.url()).searchParams.get('state')!;
        const originalFetch = globalThis.fetch;
        const aiCalls: any[] = [];
        let replyReady = Promise.resolve();
        globalThis.fetch = async (input, options) => {
          const url = new URL(String(input));
          if (url.host === 'api.anthropic.com') {
            aiCalls.push(JSON.parse(JSON.parse(String(options?.body)).messages[0].content));
            await replyReady;
            const text = JSON.stringify({
              answer:
                aiCalls.length === 1
                  ? 'Your Strava run counts towards this week’s total.'
                  : 'You covered 10.7 km in the last seven days, including 6.2 km from Strava. That easy run is doing its job if you finish with enough breath to chat. Keep that same relaxed effort on your next easy day.',
              intent: 'discuss',
            });
            return Response.json({ stop_reason: 'end_turn', content: [{ type: 'text', text }] });
          }
          assert.equal(url.host, 'www.strava.com');
          if (url.pathname === '/oauth/token')
            return Response.json({
              athlete: { id: width },
              access_token: 'fixture-token',
              refresh_token: 'fixture-refresh',
              expires_at: Date.now() / 1000 + 3600,
            });
          const run = {
            id: 7001,
            distance: 6200,
            moving_time: 1900,
            sport_type: 'Run',
            start_date: new Date().toISOString(),
          };
          return Response.json(
            url.searchParams.get('page') === '1'
              ? [
                  run,
                  {
                    ...run,
                    id: 7002,
                    sport_type: 'TrailRun',
                    distance: 8200,
                    start_date: add(today('Europe/Berlin'), -60) + 'T12:00:00Z',
                  },
                ]
              : [],
          );
        };
        try {
          await page.goto(
            '/strava/callback?state=' + encodeURIComponent(stravaState) + '&code=fixture&scope=activity:read',
          );
          await page.waitForURL('**/activities#recent-runs');
          assert.equal(await page.locator('.run-entry').count(), 2);
          await click('Refresh Strava');
          assert.equal(await page.locator('.run-entry').count(), 2);
          await page.goto('/calendar');
          const todaySession = page.locator('#today details').first();
          await todaySession.locator('summary').click();
          await todaySession.getByLabel('Type / intensity').fill('easy');
          await todaySession.getByLabel('Description').fill('Morning easy run');
          await todaySession.getByLabel('Distance (m)').fill('6000');
          await todaySession.getByRole('button', { name: 'Save workout' }).click();
          await page.getByRole('link', { name: /Strava · 6.2 km/ }).click();
          await page.locator('.run-entry[open]').getByRole('link', { name: 'View on Strava' }).waitFor();
          assert.ok(await page.evaluate('document.documentElement.scrollWidth <= innerWidth'));
          await page.locator('.run-entry[open] select').selectOption({ index: 1 });
          await click('Link and mark done');
          await page.getByText('Morning easy run · done', { exact: true }).waitFor();
          await page.locator('#log-run input[name=day]').fill(add(today('Europe/Berlin'), -2));
          await page.locator('#log-run input[name=meters]').fill('4500');
          await page.locator('#log-run input[name=seconds]').fill('1400');
          await click('Add run');
          await page.getByText('Manual', { exact: true }).waitFor();
          assert.deepEqual(await page.locator('.run-source').allTextContents(), [
            'Strava',
            'Manual',
            'Strava',
          ]);
          if (width === 390) {
            await page.goto('/coach');
            await page.getByText('Strava runs are in your log only').waitFor();
            const thisWeek = page.locator('.coach-stats dd').first();
            const before = await thisWeek.innerText();
            assert.ok(['6.2 km', '10.7 km'].includes(before));
            await click('Turn on plan comparison');
            await page.getByText('Strava runs are in your log only').waitFor({ state: 'hidden' });
            assert.equal(new URL(page.url()).pathname, '/coach');
            assert.equal(await thisWeek.innerText(), before);
            await click('Review mileage and next workout');
            await page
              .getByText('Review my mileage and adjust my next workout if needed.', { exact: false })
              .first()
              .waitFor();
            assert.equal(await page.locator('[name=chatContext], form[action="/coach/consent"]').count(), 0);
            process.env.STRAVA_AI_PROVIDERS = 'anthropic,gemini';
            await page.reload();
            await page.getByText('Allow AI replies?').waitFor();
            assert.equal(await page.getByLabel('Reply type').count(), 0);
            assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
            if (process.env.PREVIEW_DIR)
              await page.locator('#chat').screenshot({ path: process.env.PREVIEW_DIR + '/consent.png' });
            await click('Enable AI replies');
            await page.getByText('AI replies · On').waitFor();
            await page.reload();
            assert.equal(aiCalls.length, 0);
            let waitingState: unknown;
            let releaseReply: () => void;
            await page.exposeFunction('coachFrame', (state: unknown) => {
              waitingState = state;
              releaseReply();
            });
            const askAndWait = async (name: string, reduceMotion: boolean) => {
              await page.emulateMedia({ reducedMotion: reduceMotion ? 'reduce' : 'no-preference' });
              replyReady = new Promise<void>((resolve) => {
                releaseReply = resolve;
              });
              // Capture the first rendered frame while the mock holds the native POST open.
              await page.evaluate(() => {
                const form = document.querySelector('#coach-question')!;
                form.addEventListener(
                  'submit',
                  () =>
                    requestAnimationFrame(() => {
                      const status = document.querySelector('#coach-wait')!;
                      (window as any).coachFrame({
                        text: status.textContent,
                        animation: getComputedStyle(status, '::before').animationName,
                        visible: status.getBoundingClientRect().bottom <= innerHeight,
                        busy: form.getAttribute('aria-busy'),
                        duplicateBlocked: !form.dispatchEvent(new Event('submit', { cancelable: true })),
                      });
                    }),
                  { once: true },
                );
              });
              await click(name);
              assert.deepEqual(waitingState, {
                text: 'Coach is reviewing your training…',
                animation: reduceMotion ? 'none' : 'coach-spin',
                visible: true,
                busy: 'true',
                duplicateBlocked: true,
              });
              await page.locator('#coach-wait').waitFor({ state: 'hidden' });
              await page.locator('#coach-reply').waitFor();
              assert.equal(await page.locator('#coach-question').getAttribute('aria-busy'), null);
            };
            await askAndWait('Review mileage and next workout', false);
            assert.equal(aiCalls[0].question, 'Review my mileage and adjust my next workout if needed.');
            await page.getByText('Your Strava run counts', { exact: false }).first().waitFor();
            assert.equal(aiCalls.length, 1);
            assert.equal(aiCalls[0].weeks[0].strava.meters, 6200);
            await page
              .getByLabel('Ask about progress', { exact: false })
              .fill('How does my Strava mileage compare?');
            await page.setViewportSize({ width: 1280, height: 900 });
            await askAndWait('Ask coach', true);
            await page.emulateMedia({ reducedMotion: 'no-preference' });
            assert.equal(aiCalls.length, 2);
            assert.equal(aiCalls[1].question, 'How does my Strava mileage compare?');
            const conversations = page.locator('#coach-conversations > summary');
            assert.equal(await page.locator('.coach-history').first().isVisible(), false);
            await conversations.click();
            for (const viewport of [1280, 390]) {
              await page.setViewportSize({ width: viewport, height: 900 });
              const fontSize = (selector: string) =>
                page
                  .locator(selector)
                  .first()
                  .evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
              assert.ok(
                (await fontSize('#coach-reply .coach-answer')) >
                  (await fontSize('.coach-history p:last-child')),
              );
              assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
              if (process.env.PREVIEW_DIR) {
                await page.locator('#coach-reply').evaluate((el) => el.scrollIntoView());
                await page.screenshot({ path: process.env.PREVIEW_DIR + '/' + viewport + 'reply.png' });
              }
            }
            await conversations.click();
            assert.equal(await page.locator('.coach-history').first().isVisible(), false);
            assert.equal(aiCalls[1].history.length, 1);
            await page.getByText('AI replies · On').click();
            await click('Turn off AI replies');
            await page.getByText('AI replies · Off').waitFor();
            await click('How’s my training going?');
            await page.getByText('AI replies · Off').waitFor();
            assert.equal(aiCalls.length, 2);
            await page.goto('/activities');
          }
        } finally {
          globalThis.fetch = originalFetch;
        }
      } else if (path === '/coach') {
        assert.match(policy, /form-action 'self' https:\/\/www\.strava\.com;/);
        const review = page.getByRole('article', { name: 'Daily review' });
        await review.getByText(/steady rhythm/).waitFor();
        const checkIn = page.locator('#check-in');
        const past = page.locator('#past-check-ins > summary');
        assert.equal(await past.count(), 0);
        assert.ok(await checkIn.isVisible());
        assert.ok(await page.locator('#progress p').first().isVisible());
        await page.getByRole('link', { name: 'Check in', exact: true }).click();
        await checkIn.getByLabel('Fatigue').fill('3');
        await click('Send check-in');
        await page.waitForURL('**/coach#coach-reply');
        await page
          .locator('#coach-reply')
          .getByText(/Check-in/)
          .waitFor();
        const report = page.locator('#past-check-ins details > summary');
        assert.equal(await past.innerText(), 'Past check-ins (1)');
        assert.equal(await report.isVisible(), false);
        await past.click();
        assert.match(await report.innerText(), /Fatigue 3\/10/);
        await report.click();
        const correction = page.getByRole('button', { name: 'Correct report' });
        assert.ok(await correction.isVisible());
        await past.press('Enter');
        assert.equal(await report.isVisible(), false);
        assert.equal(await correction.isVisible(), false);
        assert.ok(await checkIn.isVisible());
        await past.click();
        await page.locator('#past-check-ins').getByLabel('Fatigue').fill('2');
        await correction.click();
        await page
          .locator('#coach-reply')
          .getByText(/Corrected check-in/)
          .waitFor();
        assert.equal(await past.innerText(), 'Past check-ins (1)');
        await past.click();
        assert.match(await report.innerText(), /Fatigue 2\/10/);
        await past.click();
        assert.equal(await report.isVisible(), false);
        assert.ok(
          await review
            .locator('p')
            .last()
            .evaluate(
              (el) =>
                parseFloat(getComputedStyle(el).fontSize) >
                parseFloat(getComputedStyle(document.body).fontSize),
            ),
        );
      } else {
        assert.match(policy, /form-action 'self';/);
      }
      await page.evaluate('document.fonts.ready.then(()=>window.scrollTo(0,0))');
      assert.ok(await page.locator('nav .links').evaluate((nav) => nav.scrollWidth <= nav.clientWidth));
      assert.ok(
        await page.evaluate('document.documentElement.scrollWidth <= innerWidth'),
        path + ' overflows',
      );
      if (process.env.PREVIEW_DIR)
        await page.screenshot({
          path: process.env.PREVIEW_DIR + '/' + width + (path.slice(1) || 'home') + '.png',
          fullPage: path === '/coach',
        });
    }
    const notifications = await page.goto('/coach/notifications');
    assert.match(
      notifications!.headers()['content-security-policy'],
      /form-action 'self' https:\/\/slack\.com;/,
    );
    await page.getByLabel('Email address').waitFor();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await click('Connect Slack');
    await page.waitForURL('https://slack.com/oauth/v2/authorize?*');
    await page.goto('/community');
    const myTotals = page.getByRole('table', { name: 'Your totals' });
    assert.deepEqual(await myTotals.getByRole('cell').allTextContents(), [
      '2',
      '3',
      '10.7 km',
      '18.9 km',
      '00:55:00',
      '01:26:40',
      '5:08 /km',
      '4:35 /km',
    ]);
    assert.equal(await page.locator('#members, a[href="#members"]').count(), 0);
    const period = page.getByLabel('Date range', { exact: true });
    for (const label of ['This week', 'This month', 'This year']) {
      await period.selectOption({ label });
      await myTotals.getByRole('columnheader', { name: label }).waitFor();
    }
    await period.selectOption('custom');
    const oldRun = add(today('Europe/Berlin'), -60);
    const from = page.locator('#totals-picker [name=from]');
    const to = page.locator('#totals-picker [name=to]');
    await from.fill(oldRun);
    await to.fill(oldRun);
    await Promise.all([
      page.waitForResponse((response) => response.url().includes('/community?range=year')),
      page.evaluate(() => document.dispatchEvent(new Event('visibilitychange'))),
    ]);
    assert.equal(await from.inputValue(), oldRun);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.getByRole('button', { name: 'Apply', exact: true }).click();
    await myTotals.getByRole('cell', { name: '8.2 km' }).waitFor();
    await page.reload();
    assert.equal(await period.inputValue(), 'custom');
    assert.equal(await to.inputValue(), oldRun);
    assert.deepEqual((await myTotals.getByRole('cell').allTextContents()).slice(0, 4), [
      '1',
      '3',
      '8.2 km',
      '18.9 km',
    ]);
    if (process.env.PREVIEW_DIR)
      await page.screenshot({ path: process.env.PREVIEW_DIR + '/' + width + 'custom.png' });
    await page.locator('.tracker-entry').first().getByText('4.5 km').waitFor();
    if (width === 390) {
      await page.getByRole('link', { name: 'Run sync' }).click();
      await page.getByText('Every 10 minutes', { exact: true }).waitFor();
      assert.equal(await page.locator('form[action="/admin/tracker"]').count(), 0);
      await page.getByRole('button', { name: 'Force sync' }).waitFor();
      const slack = page.getByRole('switch', { name: 'Slack sync' });
      assert.equal(await slack.getAttribute('aria-checked'), 'true');
      await slack.click();
      await page.getByText('Slack sync is off for everyone.').waitFor();
      await page.reload();
      assert.equal(await slack.getAttribute('aria-checked'), 'false');
      const beforeSlack = globalThis.fetch;
      process.env.SLACK_BOT_TOKEN = 'xoxb-fixture';
      process.env.SLACK_CHANNEL_ID = 'C123';
      const permalink = 'https://example.slack.com/archives/C123/p1797840262543389';
      try {
        const publish = page.getByRole('button', { name: 'Publish to Slack' });
        assert.ok(await publish.isDisabled());
        await rows("UPDATE athletes SET slack_channel='C123' WHERE google_sub='fixture-1'");
        const { leaders } = await import('../lib/tracker/data');
        await rows(
          `INSERT INTO activities(athlete,day,kind,meters,seconds,shared,source_id)
           SELECT id,$1,'run',5000,1800,true,'weekly-fixture' FROM athletes WHERE google_sub='fixture-1'`,
          [add((await leaders()).week, -3)],
        );
        const sends: string[] = [];
        globalThis.fetch = async (url, options) => {
          assert.equal(url, 'https://slack.com/api/chat.postMessage');
          sends.push(JSON.parse(String(options?.body)).text);
          return Response.json({ ok: true });
        };
        await slack.click();
        await page.getByText('Slack sync is on for everyone.').waitFor();
        const ranking = await page.locator('#weekly-slack .recap li').first().innerText();
        await publish.click();
        const dialog = page.getByRole('dialog', { name: 'Publish to #C123?' });
        await dialog.getByRole('button', { name: 'Cancel' }).click();
        assert.equal(sends.length, 0);
        await publish.click();
        await dialog.getByRole('button', { name: 'Publish leaderboard' }).click();
        await page.getByText('Leaderboard published to #C123.').waitFor();
        assert.ok(sends[0].includes(ranking));
        await page.reload();
        await publish.click();
        await dialog.getByRole('button', { name: 'Publish again' }).waitFor();
        assert.ok(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth));
        await page.keyboard.press('Escape');
        assert.equal(sends.length, 1);
        await slack.click();
        await page.getByText('Slack sync is off for everyone.').waitFor();
        globalThis.fetch = async (url) => {
          assert.equal(
            url,
            'https://slack.com/api/chat.getPermalink?channel=C123&message_ts=1797840262.543389',
          );
          return Response.json({ ok: true, channel: 'C123', permalink });
        };
        await page.reload();
        await page.getByLabel('Slack message link').fill(permalink);
        await click('Review message');
        await page.getByRole('button', { name: 'Delete permanently' }).waitFor();
        assert.equal(
          await page.getByRole('link', { name: /Open this message/ }).getAttribute('href'),
          permalink,
        );
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
        await page.locator('#slack-message').getByRole('button', { name: 'Cancel' }).click();
        await page.getByLabel('Slack message link').waitFor();
      } finally {
        globalThis.fetch = beforeSlack;
        delete process.env.SLACK_BOT_TOKEN;
        delete process.env.SLACK_CHANNEL_ID;
        await rows("DELETE FROM activities WHERE source_id='weekly-fixture'");
        await rows("UPDATE athletes SET slack_channel=NULL WHERE google_sub='fixture-1'");
      }
      const beforeEmail = globalThis.fetch;
      let emailRequests = 0;
      try {
        globalThis.fetch = async (url, options) => {
          assert.equal(url, 'https://api.resend.com/emails');
          assert.deepEqual(JSON.parse(String(options?.body)).to, ['recipient@example.com']);
          emailRequests++;
          return Response.json({ id: 'test-email' });
        };
        await page.getByLabel('Recipient email').fill('recipient@example.com');
        await click('Send test email');
        await page.getByText('Resend accepted the test email.', { exact: false }).waitFor();
        assert.equal(await slack.getAttribute('aria-checked'), 'false');
        assert.equal(emailRequests, 1);
        await page.reload();
        assert.equal(emailRequests, 1);
      } finally {
        globalThis.fetch = beforeEmail;
      }
      const cutoff = page.getByLabel('Post activities after');
      await cutoff.fill('2028-02-29');
      await click('Save date');
      await page.getByText('Slack will include only activities after 2028-02-29.').waitFor();
      await page.reload();
      assert.equal(await cutoff.inputValue(), '2028-02-29');
      assert.equal(await slack.getAttribute('aria-checked'), 'false');
      if (process.env.PREVIEW_DIR)
        await page.screenshot({ path: process.env.PREVIEW_DIR + '/slack-date.png' });
      await slack.press('Space');
      await page.getByText('Slack sync is on for everyone.').waitFor();
      assert.equal(await cutoff.inputValue(), '2028-02-29');
      await click('Clear date');
      await page.getByText('Slack date filter cleared.').waitFor();
      assert.equal(await cutoff.inputValue(), '');
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      assert.equal(await page.getByRole('link', { name: 'Run tracker', exact: true }).count(), 0);
      await page.getByRole('link', { name: 'Runners', exact: true }).click();
    }
    await page.getByLabel('Show my race', { exact: false }).check();
    await page.getByLabel('Share my published', { exact: false }).check();
    await click('Save visibility');
    await page.goto('/');
    await page.getByRole('link', { name: 'Next week' }).click();
    await page.getByRole('heading', { name: 'Week 9 of 16' }).waitFor();
    assert.equal(await page.locator('button.session').count(), 7);
    const long = page.locator('button.session.long');
    await long.click();
    assert.equal(await long.getAttribute('aria-pressed'), 'true');
    const guide = page.locator(width === 390 ? '.entry .guide:visible' : '.guide-slot .guide:visible');
    await guide.getByText('Steady endurance run', { exact: false }).waitFor();
    if (process.env.PREVIEW_DIR) {
      await page.mouse.move(0, 0);
      await page.evaluate('document.fonts.ready.then(()=>window.scrollTo(0,0))');
      await page.screenshot({ path: process.env.PREVIEW_DIR + '/' + width + 'week.png', fullPage: true });
    }
    const hash = '#' + (await guide.getAttribute('id'))!.replace('guide-', 'w');
    await guide.getByRole('link', { name: 'Edit workout' }).click();
    await page.locator(hash + '[open] .workout-editor').waitFor();
    assert.ok(await page.evaluate('document.documentElement.scrollWidth <= innerWidth'));
    await page.goBack();
    await page.getByRole('link', { name: 'Previous week' }).click();
    await page.getByRole('heading', { name: 'Week 8 of 16' }).waitFor();
  }
  const [a, b] = pages;
  assert.equal(await b.getByRole('link', { name: 'Admin' }).count(), 0);
  const adminNav = a.getByRole('navigation', { name: 'Administration' });
  for (const width of [1280, 390, 320]) {
    await a.setViewportSize({ width, height: 900 });
    await a.getByRole('link', { name: 'Admin', exact: true }).click();
    await a.getByRole('heading', { name: 'Run sync' }).waitFor();
    assert.deepEqual(await adminNav.getByRole('link').allTextContents(), [
      'Run sync',
      'AI coaching',
      'Training plans',
    ]);
    assert.equal(await adminNav.locator('[aria-current]').innerText(), 'Run sync');
    const inviteLink = await a.locator('#invite-link').getAttribute('href');
    assert.equal(new URL(inviteLink!).searchParams.get('token'), process.env.INVITE_TOKEN);
    assert.ok(await a.evaluate('document.documentElement.scrollWidth <= innerWidth'));
    if (process.env.PREVIEW_DIR)
      await a.screenshot({ path: process.env.PREVIEW_DIR + '/' + width + 'admin.png' });
    await a.getByRole('switch', { name: 'Slack sync' }).waitFor();
    await a.getByLabel('Post activities after').waitFor();
    await adminNav.getByRole('link', { name: 'Training plans' }).click();
    await a.getByRole('heading', { name: 'Training plans' }).waitFor();
    assert.equal(await adminNav.locator('[aria-current]').innerText(), 'Training plans');
    await adminNav.getByRole('link', { name: 'Run sync' }).click();
  }
  await a.getByRole('link', { name: 'AI coaching' }).click();
  assert.ok(await a.evaluate('document.documentElement.scrollWidth <= innerWidth'));
  await a.getByLabel('Model', { exact: true }).selectOption('claude-haiku-5-5');
  await a.getByRole('button', { name: 'Save model' }).click();
  await a.getByRole('status').waitFor();
  assert.equal(await adminNav.locator('[aria-current]').innerText(), 'AI coaching');
  await adminNav.getByRole('link', { name: 'Training plans' }).click();
  const planRow = a.locator('#plan-steady-5000');
  await planRow.getByRole('button', { name: /Disable/ }).click();
  await planRow.getByText('Disabled', { exact: true }).waitFor();
  await b.goto('/settings?new=1');
  assert.equal(await b.locator('option[value="steady-5000"]').count(), 0);
  for (const width of [390, 1280]) {
    await a.setViewportSize({ width, height: 900 });
    for (const screen of ['plans', 'editor']) {
      if (screen === 'editor') await planRow.getByRole('link', { name: /Edit/ }).click();
      await a.evaluate('document.fonts.ready.then(()=>window.scrollTo(0,0))');
      assert.ok(
        await a.evaluate('document.documentElement.scrollWidth <= innerWidth'),
        screen + ' overflows',
      );
      if (process.env.PREVIEW_DIR)
        await a.screenshot({ path: process.env.PREVIEW_DIR + '/' + width + screen + '.png' });
    }
    if (width === 390) await a.getByRole('link', { name: /Training plans/ }).click();
  }
  await a.getByLabel('Plan name').fill('Five kilometres');
  await a.getByLabel('Week 1 day 2 type').selectOption('tempo');
  await a.getByLabel('Week 1 day 2 description').fill('4 km tempo run');
  await a.locator('#guides summary').filter({ hasText: 'tempo' }).click();
  await a.getByLabel('tempo guide').fill('Keep an even effort.');
  await a.getByRole('button', { name: 'Save changes' }).click();
  await a.getByRole('status').waitFor();
  assert.equal(await a.getByLabel('Week 1 day 2 description').inputValue(), '4 km tempo run');
  assert.equal(await a.getByLabel('tempo guide').inputValue(), 'Keep an even effort.');
  await a.getByRole('link', { name: /Training plans/ }).click();
  await planRow.getByRole('button', { name: /Enable/ }).click();
  await planRow.getByText('Enabled', { exact: true }).waitFor();
  await b.getByLabel('Distance in km').focus();
  await b.locator('option[value="steady-5000"]').waitFor({ state: 'attached' });
  assert.match(await b.locator('option[value="steady-5000"]').innerText(), /Five kilometres/);
  const unsaved = await a.context().newPage();
  await unsaved.goto('/settings?new=1');
  await unsaved.getByLabel('Race name').fill('Autumn run');
  await a.getByRole('link', { name: 'Add training plan' }).click();
  await a.getByLabel('Plan name').fill('Autumn marathon');
  await a.getByLabel('Start with').selectOption('steady-42195');
  assert.equal(await a.getByLabel('Distance in km').inputValue(), '42.195');
  assert.equal(await a.getByLabel('Number of weeks').inputValue(), '16');
  await a.getByLabel('Number of weeks').fill('12');
  await a.getByText('The last 12 weeks', { exact: false }).waitFor();
  if (process.env.PREVIEW_DIR) await a.screenshot({ path: process.env.PREVIEW_DIR + '/create.png' });
  await a.getByRole('button', { name: 'Create plan' }).click();
  await a.getByRole('status').waitFor();
  assert.equal(await a.locator('.plan-week').count(), 12);
  const key = new URL(a.url()).pathname.split('/').pop()!;
  const customOption = unsaved.locator('option[value="' + key + '"]');
  assert.equal(await customOption.count(), 0);
  await a.getByRole('link', { name: /Training plans/ }).click();
  const created = a.locator('#plan-' + key);
  await created.getByRole('button', { name: /Enable/ }).click();
  await customOption.waitFor({ state: 'attached', timeout: 5000 });
  assert.match(await customOption.innerText(), /12 weeks.*Autumn marathon/);
  assert.equal(await unsaved.getByLabel('Race name').inputValue(), 'Autumn run');
  const picker = unsaved.getByRole('combobox', { name: 'Training plan', exact: true });
  await picker.selectOption(key);
  assert.equal(await picker.inputValue(), key);
  await a.goto('/admin/plans');
  await a.mouse.move(0, 0);
  for (const width of [1280, 390, 320]) {
    await a.setViewportSize({ width, height: 900 });
    assert.ok(await a.evaluate('document.documentElement.scrollWidth <= innerWidth'));
    if (width === 1280) {
      const positions = await created
        .locator('.plan-title,.availability,.edit-plan,button')
        .evaluateAll((nodes) =>
          nodes.map((node) => {
            const bounds = node.getBoundingClientRect();
            return bounds.y + bounds.height / 2;
          }),
        );
      assert.ok(Math.max(...positions) - Math.min(...positions) < 2);
      assert.ok(
        await created
          .locator('button')
          .evaluate(
            (button) =>
              button.getBoundingClientRect().top - button.closest('.plan-row')!.getBoundingClientRect().top >=
              16,
          ),
      );
    }
    if (process.env.PREVIEW_DIR)
      await a.screenshot({ path: process.env.PREVIEW_DIR + '/' + width + 'managed.png' });
  }
  await a.getByLabel('Filter by distance').selectOption('42195');
  assert.equal(await a.locator('.plan-row:visible').count(), 2);
  await created.getByRole('button', { name: /Disable/ }).click();
  await customOption.waitFor({ state: 'detached', timeout: 5000 });
  assert.equal(await unsaved.locator('option[value="steady-42195"]').count(), 1);
  await unsaved.getByLabel('Distance in km').fill('12');
  await unsaved.getByText('No plan fits this distance.', { exact: false }).waitFor();
  await a.getByRole('link', { name: 'Add training plan' }).click();
  await a.getByLabel('Start with').selectOption('steady-10000');
  await a.getByLabel('Distance in km').fill('12');
  await a.getByLabel('Plan name').fill('Park 12K');
  await a.getByLabel('Enabled for new goals').check();
  await a.getByRole('button', { name: 'Create plan' }).click();
  await a.getByRole('status').waitFor();
  const parkKey = new URL(a.url()).pathname.split('/').pop()!;
  await unsaved.locator('option[value="' + parkKey + '"]').waitFor({ state: 'attached', timeout: 5000 });
  assert.equal(await picker.inputValue(), parkKey);
  assert.equal(await unsaved.locator('#fit').innerText(), '');
  await unsaved.close();
  await a.setViewportSize({ width: 390, height: 900 });
  await b.goto('/coach');
  await b.getByText('Allow AI replies?').waitFor();
  assert.equal(await b.getByLabel('Reply type').count(), 0);
  await b.getByRole('button', { name: 'Keep questions local' }).click();
  await b.reload();
  await b.getByText('AI replies · Off').waitFor();
  assert.doesNotMatch(await b.content(), /anthropic|claude|haiku|gemini/i);
  await b.goto('/community');
  await a.goto('/community');
  await a.getByText('Shared races', { exact: true }).click();
  await a
    .locator('#shared-races details')
    .filter({ hasText: 'Runner 2' })
    .getByText('Follow milestones')
    .click();
  await b.getByText('Publish to followers').click();
  await a.goto('/');
  await a.getByText('Completed a training week', { exact: false }).waitFor();
  await a.goto('/coach');
  await a.getByLabel('Ask about progress', { exact: false }).fill('Can I have an easier session?');
  await a.getByRole('button', { name: 'Ask coach' }).click();
  await a.getByText('Accept change').click();
  await a.getByText('Proposed change').waitFor({ state: 'hidden' });
  await a.goto('/calendar');
  await a.emulateMedia({ media: 'print' });
  assert.equal(await a.locator('header').isVisible(), false);
  assert.ok((await a.pdf({ format: 'A4' })).length > 1000);
  await a.emulateMedia({ media: 'screen' });
  for (const page of pages) {
    await page.goto('/');
    await page.getByRole('button', { name: 'Dark mode' }).click();
    await page.getByRole('button', { name: 'Light mode' }).waitFor();
    if (process.env.PREVIEW_DIR)
      await page.screenshot({
        path: process.env.PREVIEW_DIR + '/' + page.viewportSize()!.width + 'dark.png',
      });
  }
  await b.getByRole('button', { name: 'Light mode' }).click();
  await b.locator('.plan-picker').click();
  // Keep the confirmed workout on the original goal. A new race has a clean 16-week plan.
  await b.getByRole('link', { name: 'Add a race' }).click();
  await b.getByLabel('Race name').fill('BMW Berlin Marathon');
  await b.getByLabel('Goal time').fill('04:00:00');
  await b.getByLabel('City (optional)').fill('Berlin');
  const future = add(today('Europe/Berlin'), 280);
  const sunday = add(future, (7 - new Date(future).getUTCDay()) % 7);
  await b.getByLabel('Race date').fill(sunday);
  await b.getByRole('button', { name: 'Preview schedule' }).click();
  await b.getByRole('button', { name: 'Activate goal' }).click();
  await b.getByText('Training starts', { exact: false }).waitFor();
  assert.equal(await b.locator('.week-strip a').count(), 16);
  await b.mouse.move(0, 0);
  for (const width of [1280, 1024, 768, 390, 320]) {
    await b.setViewportSize({ width, height: 1000 });
    await b.evaluate('document.fonts.ready.then(()=>window.scrollTo(0,0))');
    assert.ok(
      await b.evaluate('document.documentElement.scrollWidth <= innerWidth'),
      'Countdown overflow at ' + width,
    );
    if (process.env.PREVIEW_DIR)
      await b.screenshot({ path: process.env.PREVIEW_DIR + '/' + width + 'berlin.png', fullPage: true });
  }
  for (const page of pages) {
    await page.goto('/settings?new=1');
    const picker = page.getByRole('combobox', { name: 'Training plan', exact: true });
    const km = page.getByLabel('Distance in km');
    assert.equal(await picker.locator('option:disabled').count(), 0);
    for (const distance of [5000, 10000, 21098]) {
      await picker.selectOption('steady-' + distance);
      assert.equal(await km.inputValue(), String(distance / 1000));
    }
    for (const [distance, template] of [
      ['5', 'steady-5000'],
      ['10', 'steady-10000'],
      ['21.1', 'steady-21098'],
      ['21.0975', 'steady-21098'],
      ['7', ''],
    ]) {
      await km.fill(distance);
      assert.equal(await picker.inputValue(), template);
      assert.ok(await km.evaluate((input: HTMLInputElement) => input.checkValidity()));
    }
    await picker.selectOption('steady-10000');
    await page.getByRole('button', { name: 'Use 10 km' }).click();
    assert.equal(await km.inputValue(), '10');
    await page.getByLabel('Race name').fill('City 10K');
    await page.getByLabel('Race date').fill(sunday);
    await page.getByLabel('Goal time').fill('00:55:00');
    await page.getByRole('button', { name: 'Preview schedule' }).click();
    await page.getByRole('heading', { name: '10K · 8 weeks' }).waitFor();
    await page.getByRole('button', { name: 'Activate goal' }).click();
    await page.getByRole('heading', { name: 'Week 1 of 8' }).waitFor();
  }
  assert.deepEqual(errors, []);
  console.log('Mobile and desktop browser journeys passed');
} finally {
  await browser.close();
  server.close();
  await finish();
}
