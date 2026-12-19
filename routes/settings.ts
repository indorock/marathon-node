import { trainingWeeks } from '../lib/dashboard';
import { Router } from 'express';
import { z } from 'zod';
import { rows, transaction } from '../db/pg';
import type { Template, StoredPlan } from '../db/templates';
import { search, signature } from '../lib/races';
import { Problem, token } from '../lib/auth';
import {
  goalQuery,
  buildPlan,
  schedule,
  insertPlan,
  change,
  revise,
  active,
  id,
  today,
  date,
  time,
  unit,
  diff,
  dow,
  type Goal,
} from '../lib/plan';

const router = Router();
const form = z.object({
  name: z.string().trim().min(1).max(160),
  city: z.string().trim().max(120),
  day: date,
  km: z.coerce.number().min(0.1).max(1000),
  target: time,
  template: z.string(),
  goal: id.optional(),
  display: z.string().trim().min(1).max(80),
  units: z.enum(['km', 'mi']),
  zone: z.string().refine((v) => {
    try {
      today(v);
      return true;
    } catch {
      return false;
    }
  }),
  weekly: z.preprocess(
    (v) => (v === '' || v === undefined ? null : v),
    z.coerce.number().min(0).max(1000).nullable(),
  ),
  available: z.preprocess(
    (x) => (Array.isArray(x) ? x : [x]),
    z.array(z.coerce.number().int().min(0).max(6)).min(1).max(7),
  ),
  provider_id: z.string().default(''),
  source_url: z.string().default(''),
  signature: z.string().default(''),
});
type Draft = z.infer<typeof form> & { version?: number; planRevision?: number; nonce: string };
function keepsSchedule(old: Goal | undefined, f: z.infer<typeof form>, distance: number) {
  return old && old.template === (f.template || null) && old.day === f.day && old.distance === distance;
}
function canSelect(t: Pick<Template, 'enabled' | 'distance'> | undefined, distance: number) {
  return t?.enabled && Math.abs(t.distance - distance) <= 5;
}
declare module 'express-session' {
  interface SessionData {
    draft?: Draft;
  }
}
router.get('/races', async (req, res) => {
  const q = z.string().trim().min(2).max(120).parse(req.query.q);
  try {
    res.json(await search(q));
  } catch {
    res.status(503).json([]);
  }
});
async function planOptions(goal?: Goal) {
  const templates = await rows<
    Pick<Template, 'name' | 'full_name' | 'distance' | 'enabled'> & { length: number }
  >(
    `SELECT name,full_name,distance,enabled,jsonb_array_length(weeks) AS length
    FROM templates WHERE enabled OR name=$1 ORDER BY distance,length,full_name,name`,
    [goal?.template],
  );
  return templates.map((t) => {
    const current = goal?.template === t.name;
    const keep = current && goal && !canSelect(t, goal.distance);
    const distance = keep ? goal.distance : t.distance;
    const duration = t.length + (t.length === 1 ? ' week' : ' weeks');
    const title = t.full_name.replace(/ · \d+ weeks?$/i, '');
    return {
      name: t.name,
      distance,
      label: (keep ? 'Keep current schedule · ' : '') + distance / 1000 + ' km · ' + duration + ' · ' + title,
      keepDay: keep ? goal.day : undefined,
      selected: goal ? current : t.name === 'steady-42195' && distance === 42195,
    };
  });
}
router.get('/settings/plans', async (req, res) => {
  const [goal] = req.query.goal
    ? await rows<Goal>(goalQuery + ' AND g.id=$2', [req.session.uid, id.parse(req.query.goal)])
    : [];
  if (req.query.goal && !goal) throw new Problem('Goal unavailable', 404);
  res.json(await planOptions(goal));
});
router.get('/settings', async (req, res) => {
  const goals = await rows<Goal>(goalQuery + ' ORDER BY active DESC,g.id DESC', [req.session.uid]);
  const goal = req.query.new
    ? undefined
    : req.query.edit
      ? goals.find((g) => g.id === id.parse(req.query.edit))
      : goals[0];
  res.render('settings', {
    goals,
    goal,
    templates: await planOptions(goal),
    signature: goal?.provider_id ? signature(goal as Required<Goal>) : '',
  });
});
router.post('/preview', async (req, res) => {
  const f = form.parse(req.body),
    uid = req.session.uid!,
    start = today(f.zone);
  const [original] = f.goal ? await rows<Goal>(goalQuery + ' AND g.id=$2', [uid, f.goal]) : [];
  if (f.goal && !original) throw new Problem('Goal unavailable', 404);
  if (f.day < start) throw new Problem('Choose today or a future race date.');
  const distance = Math.round(f.km * 1000);
  if (!f.signature || signature({ ...f, distance }) !== f.signature) {
    f.provider_id = '';
    f.source_url = '';
  }
  const [template] = await rows<StoredPlan>('SELECT * FROM templates WHERE name=$1', [f.template]);
  const keep = keepsSchedule(original, f, distance);
  if (f.template && (!template || (!keep && !canSelect(template, distance))))
    throw new Problem('Choose a matching distance or the race-only option.');
  const plan = keep
    ? (await schedule(uid, original.id)).filter((w) => w.day >= start)
    : buildPlan(template, f.day, distance, start);
  const nonce = token();
  req.session.draft = { ...f, version: original?.version, planRevision: template?.revision, nonce };
  const conflicts = plan.filter(
    (w) => !['race', 'rest'].includes(w.kind) && !f.available.includes(dow(w.day)),
  ).length;
  const late = template && !keep ? Math.max(0, template.weeks.length * 7 - diff(f.day, start) - 1) : 0;
  const training = plan.filter((w) => w.kind !== 'race' && !('status' in w && w.status === 'skipped'));
  const { weeks } = trainingWeeks(f.day, start, training, template?.weeks.length ?? 0, undefined);
  const peak = weeks.reduce((a, b) => (a.meters >= b.meters ? a : b));
  const opening = plan.filter((w) => diff(w.day, plan[0].day) < 7);
  const first = training.filter((w) => diff(w.day, plan[0].day) < 7);
  const firstWeek = first.reduce((sum, w) => sum + (w.meters ?? 0), 0);
  res.render('preview', {
    f,
    plan,
    late,
    conflicts,
    template,
    keep,
    original,
    nonce,
    firstWeek,
    opening,
    peak,
    partial: weeks.some((w) => w.partial),
    firstPartial: first.some((w) => w.meters == null),
  });
});
router.post('/goals', async (req, res) => {
  const f = req.session.draft,
    uid = req.session.uid!;
  if (!f || f.nonce !== req.body.preview) throw new Problem('Preview your goal first.');
  const start = today(f.zone),
    distance = Math.round(f.km * 1000);
  await transaction(async (db) => {
    await db.query('UPDATE athletes SET name=$2,zone=$3,units=$4,weekly_m=$5,available=$6 WHERE id=$1', [
      uid,
      f.display,
      f.zone,
      f.units,
      f.weekly == null ? null : Math.round(f.weekly * unit(f.units)),
      f.available,
    ]);
    const [old] = f.goal ? await rows<Goal>(goalQuery + ' AND g.id=$2 FOR UPDATE', [uid, f.goal], db) : [];
    if (f.day < start || (f.goal && old?.version !== f.version))
      throw new Problem('Plan changed. Please preview again.', 409);
    const rebuild = !keepsSchedule(old, f, distance);
    const [template] = await rows<StoredPlan>(
      'SELECT * FROM templates WHERE name=$1 FOR SHARE',
      [f.template],
      db,
    );
    if (rebuild && f.template && (!canSelect(template, distance) || template.revision !== f.planRevision))
      throw new Problem('The training plan changed. Choose a plan and preview it again.', 409);
    const [race] = await rows(
      `INSERT INTO races(name,day,distance,city,provider_id,source_url) VALUES($1,$2,$3,$4,$5,$6)
 ON CONFLICT(provider_id,day,distance) WHERE provider_id IS NOT NULL DO UPDATE SET provider_id=excluded.provider_id RETURNING id`,
      [f.name, f.day, distance, f.city, f.provider_id || null, f.source_url || null],
      db,
    );
    await db.query('UPDATE goals SET active=false,version=version+1 WHERE athlete=$1 AND active', [uid]);
    const args = [uid, race.id, f.target, f.template || null, start];
    const [goal] = old
      ? await rows(
          'UPDATE goals SET race=$2,target=$3,template=$4,started=$5,active=true,version=version+1 WHERE athlete=$1 AND id=$6 RETURNING id',
          [...args.slice(0, 4), rebuild ? start : old.started, old.id],
          db,
        )
      : await rows(
          'INSERT INTO goals(athlete,race,target,template,started) VALUES($1,$2,$3,$4,$5) RETURNING id',
          args,
          db,
        );
    if (
      old &&
      (old.name !== f.name ||
        old.city !== f.city ||
        old.day !== f.day ||
        old.distance !== distance ||
        (old.provider_id || '') !== f.provider_id)
    ) {
      await db.query('UPDATE goals SET discover=false,sharing=false WHERE id=$1', [goal.id]);
      await db.query('UPDATE posts SET archived=true WHERE goal=$1', [goal.id]);
      await db.query('DELETE FROM connections_social WHERE viewer=$1 OR author=$1', [goal.id]);
    }
    if (rebuild) {
      await db.query(
        "UPDATE workouts w SET status='done' WHERE athlete=$1 AND goal=$2 AND status='planned' AND EXISTS (SELECT 1 FROM activities a WHERE a.workout=w.id AND NOT a.excluded)",
        [uid, goal.id],
      );
      await db.query(
        "UPDATE workouts SET status='archived' WHERE athlete=$1 AND goal=$2 AND day>=$3 AND status!='done'",
        [uid, goal.id, start],
      );
      await insertPlan(db, uid, goal.id, buildPlan(template, f.day, distance, start));
    }
  });
  delete req.session.draft;
  res.redirect(303, '/');
});
router.post('/workout/:id', async (req, res) => {
  const uid = req.session.uid!,
    wid = id.parse(req.params.id),
    edit = change.parse(req.body);
  const status = z.enum(['planned', 'done', 'skipped']).parse(req.body.status);
  await transaction(async (db) => {
    await db.query('SELECT id FROM athletes WHERE id=$1 FOR UPDATE', [uid]);
    const goal = await active(uid, db);
    if (
      !goal ||
      edit.day < goal.started ||
      edit.day > goal.day ||
      (status === 'done' && edit.day > today(res.locals.user.zone))
    )
      throw new Problem('Check the workout date.');
    await revise(db, uid, wid, edit, status, 'Athlete edit');
  });
  res.redirect(303, '/calendar#w' + wid);
});
export default router;
