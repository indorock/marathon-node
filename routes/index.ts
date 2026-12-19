import { latestReview } from '../lib/dailyCoach';
import channels from './coachChannels';
import * as dashboard from '../lib/dashboard';
import social from './social';
import { latest } from '../lib/tracker/data';
import { feed } from '../lib/social';
import coach from './coach';
import { checks, summary } from '../lib/coach';
import activities from './activities';
import { overview } from '../lib/progress';
import { Router } from 'express';
import { rows } from '../db/pg';
import { Problem } from '../lib/auth';
import * as plan from '../lib/plan';
import settings from './settings';
const router = Router();
router.use((_req, res, next) => {
  Object.assign(res.locals, { p: plan, now: plan.today(res.locals.user.zone) });
  next();
});
router.use(settings, activities, channels, coach, social);
router.get(['/', '/calendar', '/goals/:id'], async (req, res) => {
  const uid = req.session.uid!,
    now = res.locals.now;
  const [goal] = await rows<plan.Goal>(
    plan.goalQuery + (req.params.id ? ' AND g.id=$2' : ' AND active'),
    req.params.id ? [uid, plan.id.parse(req.params.id)] : [uid],
  );
  if (!goal && req.params.id) throw new Problem('Goal not found', 404);
  if (!goal) return res.redirect('/settings');
  const progress = await overview(uid, now, goal);
  const workouts = progress.plan;
  const dayRuns = new Map<string, typeof progress.log>();
  for (const run of progress.log) {
    if (run.excluded && (run.id > 0 || progress.compare)) continue;
    const entries = dayRuns.get(run.day) ?? [];
    entries.push(run);
    dayRuns.set(run.day, entries);
  }
  const [template] = await rows(
    'SELECT full_name,info,jsonb_array_length(weeks) AS length FROM templates WHERE name=$1',
    [goal.template],
  );
  const days = plan.diff(goal.day, now);
  const calendar = req.path !== '/';
  const program = dashboard.trainingWeeks(goal.day, now, workouts, template?.length ?? 0, req.query.week);
  res.render('index', {
    goal,
    days,
    workouts,
    dayRuns,
    template,
    calendar,
    program,
    dashboard,
    berlin: dashboard.isBerlinMarathon(goal),
    countdown: dashboard.remaining(days),
    recent: calendar ? [] : await latest(3),
    social: calendar
      ? null
      : await feed(goal, req.query.before ? plan.id.parse(req.query.before) : 2147483647),
    ...progress,
    review: calendar ? null : await latestReview(uid,goal.id,now),
    advice: summary(goal, progress, await checks(uid), now, res.locals.user),
  });
});
export default router;
