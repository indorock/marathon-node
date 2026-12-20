import { trackerConfig } from '../lib/tracker/config';
import { latest, leaders, pace, settings, personalTotals, totalsPeriods } from '../lib/tracker/data';
import { Router } from 'express';
import { z } from 'zod';
import { Problem } from '../lib/auth';
import { active, date, id } from '../lib/plan';
import { milestones, sharedRaces } from '../lib/social';
import { logDays } from '../lib/strava';
import { rows, transaction } from '../db/pg';
const social = Router();
social.get('/community', async (req, res) => {
  const today = res.locals.now;
  const periods = totalsPeriods(today);
  const range = z
    .enum(['recent', 'week', 'month', 'year', 'custom'])
    .default('recent')
    .parse(req.query.range);
  const from = range === 'custom' ? date.parse(req.query.from) : periods[range].from;
  const to = range === 'custom' ? date.parse(req.query.to) : today;
  if (from < '0001-01-01' || from > to || to > today)
    throw new Problem('Choose a start date on or before the end date and an end date no later than today.');
  const dates = new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeZone: 'UTC' });
  const goal = await active(req.session.uid!);
  const mine = goal
    ? await rows('SELECT id,milestone,created,archived FROM posts WHERE goal=$1 ORDER BY id DESC', [goal.id])
    : [];
  const page = z.coerce.number().int().min(1).max(100000).default(1).parse(req.query.page);
  const config = await settings();
  const [sharing] = await rows(
    `SELECT a.slack_channel,c.athlete AS connected,c.problem FROM athletes a
     LEFT JOIN connections c ON c.athlete=a.id WHERE a.id=$1`,
    [req.session.uid],
  );
  const [races, activities, totals, board] = await Promise.all([
    sharedRaces(goal),
    latest(21, (page - 1) * 20),
    personalTotals(req.session.uid!, today, from, to),
    leaders(),
  ]);
  res.render('community', {
    goal,
    races,
    milestones,
    mine,
    page,
    pageUrl(n: number) {
      const params = new URLSearchParams({ page: String(n) });
      if (range !== 'recent') params.set('range', range);
      if (range === 'custom') {
        params.set('from', from);
        params.set('to', to);
      }
      return '/community?' + params + '#recent';
    },
    entries: activities.slice(0, 20),
    more: activities.length > 20,
    totals,
    periods,
    range,
    from,
    to,
    dateLabel: dates.formatRange(new Date(from), new Date(to)),
    logDays,
    board,
    config,
    pace,
    sharing,
    saved: req.query.saved === '1',
  });
});
social.post('/community/hide', async (req, res) => {
  const hidden = await rows('UPDATE activities SET shared=false WHERE athlete=$1 AND id=$2 RETURNING id', [
    req.session.uid,
    id.parse(req.body.activity),
  ]);
  if (!hidden.length) throw new Problem('Activity unavailable.', 404);
  res.redirect(303, '/community#recent');
});
social.post('/community/sharing', async (req, res) => {
  // This setting only applies to manual and watch entries.
  const channel = z.string().max(80).optional().parse(req.body.slack);
  if (channel !== undefined && channel !== trackerConfig().channel)
    throw new Problem('Slack channel changed. Reload and retry.', 409);
  await rows('UPDATE athletes SET slack_channel=$2 WHERE id=$1', [req.session.uid, channel ?? null]);
  res.redirect(303, '/community?saved=1#sharing');
});
social.post('/community', async (req, res) => {
  const uid = req.session.uid!,
    action = z
      .enum(['visibility', 'publish', 'delete', 'follow', 'dismiss', 'unfollow', 'remove', 'restore'])
      .parse(req.body.action);
  await transaction(async (db) => {
    const gid = id.parse(req.body.goal);
    const locked = await rows(
      'SELECT id FROM goals WHERE athlete=$1 AND id=$2 AND active FOR UPDATE',
      [uid, gid],
      db,
    );
    if (!locked.length) throw new Problem('Goal changed. Reload the page.', 409);
    const g = await active(uid, db);
    if (action === 'visibility') {
      const discover = req.body.discover === 'yes';
      await db.query('UPDATE goals SET discover=$2,sharing=$3 WHERE id=$1', [
        gid,
        discover,
        discover && req.body.sharing === 'yes',
      ]);
      return;
    }
    if (action === 'delete') {
      await db.query('DELETE FROM posts WHERE goal=$1 AND id=$2', [gid, id.parse(req.body.post)]);
      return;
    }
    if (action === 'publish') {
      if (!g.sharing || !g.discover) throw new Problem('Enable sharing to post.', 403);
      await db.query('INSERT INTO posts(goal,milestone) VALUES($1,$2)', [
        gid,
        z.enum(milestones).parse(req.body.milestone),
      ]);
      return;
    }
    if (!g.discover) throw new Problem('Enable goal visibility first.', 403);
    const other = (await sharedRaces(g, db)).find((r) => r.id === id.parse(req.body.other));
    if (!other || other.id === gid) throw new Problem('Runner unavailable', 404);
    if (action === 'remove') {
      await db.query(
        "UPDATE connections_social SET state='removed' WHERE viewer=$1 AND author=$2 AND state='following'",
        [other.id, gid],
      );
      return;
    }
    if (action === 'restore') {
      await db.query("DELETE FROM connections_social WHERE viewer=$1 AND author=$2 AND state='removed'", [
        other.id,
        gid,
      ]);
      return;
    }
    if (action === 'unfollow') {
      await db.query("DELETE FROM connections_social WHERE viewer=$1 AND author=$2 AND state!='removed'", [
        gid,
        other.id,
      ]);
      return;
    }
    if (other.state === 'removed') throw new Problem('Follow unavailable', 403);
    await db.query(
      `INSERT INTO connections_social(viewer,author,state) VALUES($1,$2,$3)
 ON CONFLICT(viewer,author) DO UPDATE SET state=excluded.state WHERE connections_social.state!='removed'`,
      [gid, other.id, action === 'follow' ? 'following' : 'dismissed'],
    );
  });
  res.redirect(303, '/community');
});
export default social;
