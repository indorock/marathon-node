import { isMember } from './auth';
import { rows, transaction } from '../db/pg';
import { askCoach, dailyConsent, stravaConsent } from './aiCoach';
import { checks, fingerprint, summary } from './coach';
import { notifyRunner } from './coachChannels';
import { coachSettings } from './models';
import { active, duration, today, type Athlete } from './plan';
import { SlackSyncDisabled } from './tracker/slack';
import { overview } from './progress';

export async function latestReview(uid: number, goal: number, day: string) {
  return (
    await rows<{ day: string; body: string; recovery: string | null }>(
      'SELECT day,body,recovery FROM coach_reviews WHERE athlete=$1 AND goal=$2 AND day<=$3 AND body IS NOT NULL ORDER BY day DESC LIMIT 1',
      [uid, goal, day],
    )
  )[0];
}

type Runner = Pick<Athlete, 'id' | 'units' | 'zone'>;
async function review(user: Runner, day: string) {
  const uid = user.id;
  const goal = await active(uid);
  if (!goal || goal.day < day) return;
  const [lease] = await rows(
    `INSERT INTO coach_reviews(athlete,goal,day) VALUES($1,$2,$3)
     ON CONFLICT(athlete,day) DO UPDATE SET claimed=now(),goal=$2
     WHERE coach_reviews.body IS NULL AND coach_reviews.claimed < now()-interval '10 minutes'
     RETURNING claimed::text AS stamp`,
    [uid, goal.id, day],
  );
  if (!lease) return;
  const data = await overview(uid, day, goal, undefined, 'all');
  const history = await checks(uid);
  const info = summary(goal, data, history, day, user);
  const missingRuns = info.logNotice && !info.logSummary;
  const model = goal.daily_consent && !info.warning && !missingRuns && (await coachSettings()).active;
  const ai =
    model && goal.daily_consent === dailyConsent(uid, model.id, goal, data)
      ? await askCoach(
          model,
          uid,
          'Review my recent training against the schedule and assess my race time goal. Highlight any unusually high training load. Give one practical next step.',
          day,
          goal,
          data,
          info,
          user.units,
          false,
          stravaConsent(goal, data),
          true,
        )
      : undefined;

  const trendAlert =
    ai?.intent === 'recovery' &&
    goal.day > day &&
    data.stats.slice(1).every((w) => w.actual.length > 0) &&
    data.stats[0].meters > Math.max(...data.stats.slice(1).map((w) => w.meters)) &&
    !data.stats[0].actual.some((r) => r.kind === 'race');
  const recovery =
    info.recovery ||
    (trendAlert ? 'Recent distance has increased. Check how you feel before your next run.' : null);

  await transaction(async (db) => {
    await db.query('SELECT id FROM athletes WHERE id=$1 FOR UPDATE', [uid]);
    const current = await active(uid, db);
    // Discard stale work if the athlete changed the plan, log, consent or check-in during inference.
    if (
      !current ||
      current.id !== goal.id ||
      current.daily_consent !== goal.daily_consent ||
      fingerprint(current, day, await overview(uid, day, current, db, 'all'), await checks(uid, db)) !==
        fingerprint(goal, day, data, history)
    ) {
      await db.query(
        'DELETE FROM coach_reviews WHERE athlete=$1 AND day=$2 AND claimed=$3 AND body IS NULL',
        [uid, day, lease.stamp],
      );
      return;
    }
    const body =
      ai?.answer ||
      [
        info.consistency,
        'Goal time · ' + duration(goal.target) + '.',
        info.goal,
        info.recovery ? '' : info.action,
      ]
        .filter(Boolean)
        .join('\n\n')
        .trim();
    const updated = await rows(
      `UPDATE coach_reviews SET body=$4,recovery=$5,training_status=$6
       WHERE athlete=$1 AND day=$2 AND claimed=$3 AND body IS NULL RETURNING day`,
      [uid, day, lease.stamp, body, recovery, info.warning ? null : info.status.label],
      db,
    );
    if (!updated.length) return;
    await db.query(
      `INSERT INTO coach_deliveries(athlete,day,channel_id)
       SELECT athlete,$2,id FROM coach_channels WHERE athlete=$1 AND (progress OR (recovery AND $3))
         AND (channel <> 'slack' OR EXISTS(SELECT FROM slack_settings WHERE enabled))`,
      [uid, day, Boolean(recovery)],
    );
  });
}

// Recheck preferences at send time. An ambiguous timeout must not trigger a second message.
async function deliver(now: Date) {
  const queue = await rows(
    `SELECT athlete,day,channel_id FROM coach_deliveries WHERE status='queued' ORDER BY day LIMIT 100`,
  );
  for (const { athlete, day, channel_id } of queue) {
    const key = [athlete, day, channel_id];
    const [job] = await rows(
      `UPDATE coach_deliveries d SET status='sending'
       FROM coach_channels c, coach_reviews r, goals g, athletes a
       WHERE d.athlete=$1 AND d.day=$2 AND d.channel_id=$3 AND d.status='queued'
       AND c.id=d.channel_id AND r.athlete=d.athlete AND r.day=d.day AND g.id=r.goal AND a.id=d.athlete
       RETURNING c.channel,c.destination,c.credentials,
         CASE WHEN c.progress THEN r.body END AS body,
         CASE WHEN c.progress THEN r.training_status END AS training_status,
         CASE WHEN c.recovery THEN r.recovery END AS recovery,
         g.active,a.zone,a.google_sub`,
      key,
    );
    if (!job) continue;
    let status = 'failed';
    try {
      if (
        job.active &&
        isMember(job.google_sub) &&
        (job.body || job.recovery) &&
        day === today(job.zone, now)
      ) {
        await notifyRunner(athlete, job.channel, job.destination, job.credentials, {
          day,
          body: job.body,
          status: job.training_status,
          recovery: job.recovery,
        });
        status = 'sent';
      } else {
        await rows('DELETE FROM coach_deliveries WHERE athlete=$1 AND day=$2 AND channel_id=$3', key);
        continue;
      }
    } catch (error) {
      if (error instanceof SlackSyncDisabled) {
        await rows('DELETE FROM coach_deliveries WHERE athlete=$1 AND day=$2 AND channel_id=$3', key);
        continue;
      }
      console.error('Coach notification failed.');
    }
    await rows('UPDATE coach_deliveries SET status=$4 WHERE athlete=$1 AND day=$2 AND channel_id=$3', [
      ...key,
      status,
    ]);
  }
}

export async function runDailyCoach(now = new Date()) {
  await rows("DELETE FROM coach_email_codes WHERE issued < now()-interval '10 minutes'");
  const candidates = await rows<Runner & { google_sub: string; race_day: string; last: string | null }>(
    `SELECT a.id,a.zone,a.units,a.google_sub,r.day AS race_day,
      (SELECT max(day) FROM coach_reviews WHERE athlete=a.id AND body IS NOT NULL) AS last
     FROM athletes a JOIN goals g ON g.athlete=a.id AND g.active JOIN races r ON r.id=g.race
     WHERE a.google_sub IS NOT NULL AND r.day >= $1::date - 1 ORDER BY a.id`,
    [today('UTC', now)],
  );
  for (const user of candidates) {
    try {
      const day = today(user.zone, now);
      if (!isMember(user.google_sub) || user.last === day || user.race_day < day) continue;
      const hour = new Intl.DateTimeFormat('en-GB', {
        timeZone: user.zone,
        hour: '2-digit',
        hourCycle: 'h23',
      }).format(now);
      if (Number(hour) >= 7) await review(user, day);
    } catch {
      console.error('Daily coaching review failed.');
    }
  }
  await deliver(now);
}
