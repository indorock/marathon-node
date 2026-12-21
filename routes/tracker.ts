import { Router, type Request, type Response } from 'express';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { rows } from '../db/pg';
import { Problem, inviteUrl } from '../lib/auth';
import { email, emailReady, EmailDeliveryError } from '../lib/coachChannels';
import { trackerConfig } from '../lib/tracker/config';
import { settings, syncStatus, leaders, sharedRows, slackEnabled } from '../lib/tracker/data';
import { mapOrigin, recap, recapPreview } from '../lib/tracker/slack';
import {
  deleteSlackPost,
  ModerationError,
  reviewSlackPost,
  type SlackPost,
} from '../lib/tracker/slackModeration';
import { deliver, poll } from '../lib/tracker/poller';
import { renderRoutePng } from '../lib/tracker/map';

export const hooks = Router();
// These endpoints authenticate independently of browser sessions.
hooks.post('/api/scheduler/sync', async (req, res) => {
  const token = process.env.SCHEDULER_TOKEN;
  if (!token || token.length < 32 || process.env.NODE_ENV !== 'production') return res.sendStatus(403);
  const auth = Buffer.from(req.get('Authorization') ?? '');
  const expected = Buffer.from('Bearer ' + token);
  if (auth.length !== expected.length || !timingSafeEqual(auth, expected)) return res.sendStatus(401);
  const result = await poll();
  if (result.status === 'rate-limited' && 'retryAt' in result && result.retryAt)
    res.set('Retry-After', String(Math.ceil((result.retryAt.getTime() - Date.now()) / 1000)));
  res.status(result.status === 'failed' ? 503 : 200).json(result);
});
hooks.get('/api/map/:key.png', async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  const key = z.uuid().safeParse(req.params.key);
  if (!key.success) return res.sendStatus(404);
  const [r] = await sharedRows<{ route: string }>(
    `SELECT c.route FROM strava_cache c JOIN shared_activities($1,$2) s USING(map_key)
    WHERE c.map_key=$3 AND s.slack`,
    [key.data],
  );
  if (!r?.route) return res.sendStatus(404);
  try {
    res.type('png').send(await renderRoutePng(r.route));
  } catch {
    res.sendStatus(404);
  }
});

async function weeklyPublication(config: Awaited<ReturnType<typeof settings>>) {
  const weekly = await leaders(true, true);
  const key = 'week-' + weekly.week;
  const [history] = await rows<{ attempts: number; sent: boolean; pending: boolean }>(
    `SELECT count(*) OVER ()::int AS attempts, sent, NOT sent AND claimed > now()-interval '30 seconds' AS pending
     FROM tracker_deliveries WHERE key=$1 OR key LIKE $1 || '-%' ORDER BY claimed DESC LIMIT 1`,
    [key],
  );
  const preview = recapPreview(weekly);
  // The first publish competes for the scheduler's claim. Each fresh preview after a send
  // allows one more post, even when two admins submit the same preview concurrently.
  const deliveryKey = history ? key + '-manual-' + history.attempts : key;
  const version = createHash('sha256')
    .update(JSON.stringify([config.channel, deliveryKey, history?.sent, preview]))
    .digest('hex');
  let disabled = '';
  if (!config.slack_enabled) disabled = 'Turn on Slack sync to publish the leaderboard.';
  else if (!config.channel || !process.env.SLACK_BOT_TOKEN)
    disabled = 'Configure the Slack bot and destination channel to publish.';
  else if (!weekly.ranking.length) disabled = 'There are no shared runs to publish for this week.';
  else if (history?.pending) disabled = 'Delivery is pending. Check Slack and refresh in 30 seconds.';
  return { weekly, preview, deliveryKey, version, disabled, history };
}

export const trackerAdmin = Router();
trackerAdmin.get('/', async (req, res) => {
  const config = await settings();
  const { preview, version, disabled, history } = await weeklyPublication(config);
  const [counts] = await rows(`SELECT count(*) FILTER(WHERE sent AND athlete IS NOT NULL)::int AS posted,
    count(*) FILTER(WHERE sent AND athlete IS NOT NULL AND claimed>=now()-interval '7 days')::int AS recent,
    count(*) FILTER(WHERE NOT sent)::int AS uncertain FROM tracker_deliveries`);
  const [connections] = await rows(
    `SELECT count(*)::int AS total,count(*) FILTER(WHERE problem IS NOT NULL)::int AS failed FROM connections`,
  );
  const { notice, emailTest, moderation, pendingPost, publication } = req.session;
  delete req.session.publication;
  delete req.session.moderation;
  if (pendingPost && (pendingPost.expires <= Date.now() || pendingPost.channel !== config.channel))
    delete req.session.pendingPost;
  delete req.session.emailTest;
  delete req.session.notice;
  res.render('admin-tracker', {
    config,
    notice,
    emailTest,
    moderation,
    pendingPost: req.session.pendingPost,
    emailFrom: emailReady() ? process.env.COACH_EMAIL_FROM : undefined,
    counts,
    connections,
    slack: !!process.env.SLACK_BOT_TOKEN,
    publicMaps: Boolean(mapOrigin()),
    status: syncStatus(config),
    inviteUrl: inviteUrl(),
    restricted: !!process.env.MEMBER_GOOGLE_SUBS?.trim(),
    testChannel: config.testChannel,
    requestId: randomUUID(),
    preview,
    publish: { version, disabled, history, result: publication },
  });
});
declare module 'express-session' {
  interface SessionData {
    notice?: string;
    emailTest?: { ok: boolean; message: string };
    moderation?: { ok: boolean; message: string };
    publication?: { ok: boolean; message: string };
    pendingPost?: SlackPost & { confirmation: string; expires: number };
  }
}
// Browsers can follow the redirect as soon as its headers arrive, before
// express-session finishes writing the confirmation to PostgreSQL.
async function returnToTracker(req: Request, res: Response, anchor = '') {
  await new Promise<void>((resolve, reject) =>
    req.session.save((error) => (error ? reject(error) : resolve())),
  );
  res.redirect(303, '/admin/tracker' + anchor);
}
trackerAdmin.post('/slack/leaderboard', async (req, res) => {
  const version = z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .parse(req.body.version);
  const config = await settings();
  const current = await weeklyPublication(config);
  const finish = async (ok: boolean, message: string) => {
    req.session.publication = { ok, message };
    await returnToTracker(req, res, '#weekly-slack');
  };
  if (current.disabled || !config.channel) return finish(false, current.disabled);
  if (version !== current.version)
    return finish(
      false,
      'The leaderboard or its delivery status changed. Review the updated preview before publishing.',
    );
  let sent;
  try {
    sent = await deliver(config.channel, current.deliveryKey, null, recap(current.weekly));
  } catch {
    return finish(false, 'Delivery could not be confirmed. Check Slack before trying again.');
  }
  return sent
    ? finish(true, 'Leaderboard published to #' + config.channel_name + '.')
    : finish(false, 'No additional message sent. Check Slack and the current sync settings.');
});
trackerAdmin.post('/slack/message', async (req, res) => {
  const action = z.enum(['review', 'cancel', 'delete']).parse(req.body.action);
  const pending = req.session.pendingPost;
  try {
    if (action === 'review') {
      delete req.session.pendingPost;
      const post = await reviewSlackPost(z.string().trim().max(2048).parse(req.body.link));
      req.session.pendingPost = { ...post, confirmation: randomUUID(), expires: Date.now() + 5 * 60000 };
    } else {
      if (!pending || pending.confirmation !== req.body.confirmation || pending.expires <= Date.now())
        throw new ModerationError('This confirmation is no longer valid. Review the message again.');
      delete req.session.pendingPost;
      if (action === 'delete') {
        // Use only the server-side selection. Keep the delivery claim so a sync cannot replay it.
        await deleteSlackPost(pending);
        req.session.moderation = {
          ok: true,
          message: 'Message deleted from Slack. Sync history is unchanged.',
        };
      }
    }
  } catch (error) {
    if (!(error instanceof ModerationError)) throw error;
    req.session.moderation = { ok: false, message: error.message };
  }
  await returnToTracker(req, res, '#slack-message');
});
trackerAdmin.post('/slack', async (req, res) => {
  const enabled = z.enum(['on', 'off']).parse(req.body.enabled) === 'on';
  await rows('UPDATE slack_settings SET enabled=$1 WHERE singleton', [enabled]);
  req.session.notice = enabled ? 'Slack sync is on for everyone.' : 'Slack sync is off for everyone.';
  await returnToTracker(req, res);
});
trackerAdmin.post('/slack/date', async (req, res) => {
  const after =
    req.body.clear === 'yes'
      ? null
      : z.iso
          .date()
          .refine((day) => day >= '0001-01-01')
          .parse(req.body.after);
  await rows('UPDATE slack_settings SET post_after=$1 WHERE singleton', [after]);
  req.session.notice = after
    ? 'Slack will include only activities after ' + after + '.'
    : 'Slack date filter cleared.';
  await returnToTracker(req, res);
});
trackerAdmin.post('/test-email', async (req, res) => {
  if (!emailReady()) throw new Problem('Configure Resend and a sender before testing email.', 503);
  const recipient = z.string().trim().max(254).pipe(z.email()).parse(req.body.email);
  const requestId = z.uuid().parse(req.body.requestId);
  try {
    await email(
      recipient,
      'Stride · Test email',
      'This test email was requested by a Stride administrator. Receiving it confirms that Coach emails can reach this inbox. No notification preferences have changed.',
      'stride-test-email/' + requestId,
    );
    req.session.emailTest = {
      ok: true,
      message: 'Resend accepted the test email. Check your inbox and spam folder.',
    };
  } catch (error) {
    if (!(error instanceof EmailDeliveryError)) throw error;
    const hints: Record<number, string> = {
      401: 'Check the Resend API key.',
      403: 'Check the sender domain, API permissions and recipient restrictions in Resend.',
      422: 'Check the sender and recipient addresses.',
      429: 'Wait a minute before trying again.',
    };
    const status = error.providerStatus;
    req.session.emailTest = {
      ok: false,
      message: status
        ? 'Resend returned HTTP ' +
          status +
          '. ' +
          (hints[status] ?? 'Check the Resend logs before retrying.')
        : 'Stride could not confirm the send. Check the Resend logs before retrying.',
    };
  }
  await returnToTracker(req, res, '#test-email');
});
trackerAdmin.post('/test', async (req, res) => {
  if (!(await slackEnabled())) throw new Problem('Slack sync is off.', 409);
  const { testChannel: channel, channel: destination } = trackerConfig();
  if (!process.env.SLACK_BOT_TOKEN || !channel || destination === channel)
    throw new Problem('Configure a separate Slack test channel.', 409);
  const key = 'test-' + z.uuid().parse(req.body.requestId);
  const { start, end } = await leaders(true, true);
  const message = recap({ start, end, ranking: [{ name: 'Sample runner', meters: 12500, runs: 2 }] });
  const sent = await deliver(channel, key, null, message).catch(() => {
    throw new Problem('Could not confirm delivery. Check the test channel.', 502);
  });
  req.session.notice = sent
    ? 'Sample recap sent to the test channel.'
    : 'This test has already been requested.';
  await returnToTracker(req, res);
});
trackerAdmin.post('/sync', async (req, res) => {
  const days = Number(z.enum(['2', '7', '14', '30']).parse(req.body.days));
  const result = await poll(days);
  req.session.notice = `Sync ${result.status}. Checked ${result.checked} activities and posted ${result.posted} to Slack. ${result.failures} feeds unavailable.`;
  await returnToTracker(req, res);
});
