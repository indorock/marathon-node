import { createHmac, randomInt } from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { rows, transaction } from '../db/pg';
import { Problem, token } from '../lib/auth';
import { authorizeSlack, connectSlack, email, emailReady, slackReady } from '../lib/coachChannels';
import { slackEnabled } from '../lib/tracker/data';
import { id } from '../lib/plan';

declare module 'express-session' {
  interface SessionData {
    coachSlack?: { state: string; uid: number; until: number };
  }
}
const router = Router();
const settings = '/coach/notifications';
router.get(settings, async (req, res) => {
  const uid = req.session.uid!;
  const channels = await rows(
    `SELECT id,channel,destination,workspace,progress,recovery,
      (SELECT status FROM coach_deliveries WHERE channel_id=c.id AND athlete=c.athlete ORDER BY day DESC LIMIT 1) AS last
     FROM coach_channels c WHERE athlete=$1`,
    [uid],
  );
  const [pending] = await rows(
    "SELECT email FROM coach_email_codes WHERE athlete=$1 AND issued > now()-interval '10 minutes' AND attempts<5",
    [uid],
  );
  res.render('notifications', {
    channels,
    pending,
    emailReady: emailReady(),
    slackReady: slackReady(),
    slackEnabled: await slackEnabled(),
    saved: req.query.saved === '1',
  });
});

router.post(settings, async (req, res) => {
  const uid = req.session.uid!,
    channel = id.parse(req.body.id);
  if (req.body.disconnect === 'yes') {
    await rows('DELETE FROM coach_channels WHERE athlete=$1 AND id=$2', [uid, channel]);
  } else {
    const updated = await rows(
      'UPDATE coach_channels SET progress=$3,recovery=$4 WHERE athlete=$1 AND id=$2 RETURNING id',
      [uid, channel, req.body.progress === 'on', req.body.recovery === 'on'],
    );
    if (!updated.length) throw new Problem('Connection unavailable.', 404);
  }
  res.redirect(303, settings + '?saved=1');
});

function digest(uid: number, code: string) {
  return createHmac('sha256', process.env.SESSION_SECRET!)
    .update('email:' + uid + ':' + code)
    .digest('hex');
}
router.post('/coach/email', async (req, res) => {
  const uid = req.session.uid!,
    address = z.string().trim().max(254).pipe(z.email()).parse(req.body.email);
  const code = String(randomInt(100000, 1000000));
  const created = await rows(
    `INSERT INTO coach_email_codes(athlete,email,digest) VALUES($1,$2,$3)
     ON CONFLICT(athlete) DO UPDATE SET email=$2,digest=$3,issued=now(),attempts=0
     WHERE coach_email_codes.issued < now()-interval '1 minute' RETURNING athlete`,
    [uid, address, digest(uid, code)],
  );
  if (!created.length) throw new Problem('Wait a minute before requesting another code.', 429);
  await email(
    address,
    'Verify your Stride email',
    'Enter ' + code + ' in Stride within 10 minutes. If you did not request this, ignore this email.',
  );
  res.redirect(303, settings);
});
router.post('/coach/email/verify', async (req, res) => {
  const uid = req.session.uid!,
    code = z
      .string()
      .trim()
      .regex(/^\d{6}$/)
      .parse(req.body.code);
  const verified = await transaction(async (db) => {
    const [attempt] = await rows(
      `UPDATE coach_email_codes SET attempts=attempts+1 WHERE athlete=$1
       AND issued > now()-interval '10 minutes' AND attempts<5 RETURNING email,digest`,
      [uid],
      db,
    );
    if (!attempt || attempt.digest !== digest(uid, code)) return false;
    await db.query('DELETE FROM coach_email_codes WHERE athlete=$1', [uid]);
    await db.query(
      "INSERT INTO coach_channels(athlete,channel,destination) VALUES($1,'email',$2) ON CONFLICT DO NOTHING",
      [uid, attempt.email],
    );
    return true;
  });
  if (!verified) throw new Problem('Invalid or expired code. Check your email or request a new code.');
  res.redirect(303, settings);
});

router.post('/coach/slack', (req, res) => {
  const state = token();
  req.session.coachSlack = { uid: req.session.uid!, state, until: Date.now() + 600000 };
  res.redirect(303, authorizeSlack(state));
});
router.get('/coach/slack/callback', async (req, res) => {
  const entry = req.session.coachSlack;
  delete req.session.coachSlack;
  if (
    !entry ||
    entry.uid !== req.session.uid ||
    entry.state !== req.query.state ||
    entry.until < Date.now() ||
    typeof req.query.code !== 'string'
  )
    throw new Problem('Slack connection cancelled or expired. Try again.', 403);
  const grant = await connectSlack(entry.uid, req.query.code);
  await rows(
    `INSERT INTO coach_channels(athlete,channel,destination,workspace,credentials)
    VALUES($1,'slack',$2,$3,$4) ON CONFLICT DO NOTHING`,
    [entry.uid, grant.user, grant.workspace, grant.credentials],
  );
  res.redirect(303, settings);
});
export default router;
