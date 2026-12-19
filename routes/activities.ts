import { Router } from 'express';
import { z } from 'zod';
import { parse } from 'csv-parse/sync';
import { rows, transaction } from '../db/pg';
import { Problem } from '../lib/auth';
import { active, id, date, revise, type Workout } from '../lib/plan';
import { overview, record } from '../lib/progress';
import { strava, comparisonAllowed, logDays } from '../lib/strava';
const router = Router();
router.use(strava);
const run = z.object({
  day: date,
  kind: z.enum(['run', 'easy', 'long', 'tempo', 'intervals', 'race', 'benchmark']),
  meters: id,
  seconds: id,
  title: z
    .string()
    .trim()
    .max(120)
    .optional()
    .transform((v) => v || null),
  elevation: z.preprocess(
    (v) => (v === '' || v == null ? null : v),
    z.coerce.number().int().min(0).max(100000).nullable(),
  ),
  shared: z
    .literal('yes')
    .optional()
    .transform((v) => v === 'yes'),
  effort: z.preprocess(
    (v) => (v === '' || v == null ? null : v),
    z.coerce.number().int().min(1).max(10).nullable(),
  ),
});
router.get('/activities', async (req, res) => {
  const uid = req.session.uid!,
    goal = await active(uid);

  const overviewData = await overview(uid, res.locals.now, goal);
  res.render('activities', {
    goal,
    ...overviewData,
    allowed: comparisonAllowed(),
    logDays,
    removed: req.query.removed,
    support: process.env.SUPPORT_EMAIL,
  });
});
// A manual completion is an athlete edit. Only the temporary reference lives with the import.
router.post('/cached/:id/confirm', async (req, res) => {
  const uid = req.session.uid!,
    cache = id.parse(req.params.id);
  const unlink = z.enum(['confirm', 'unlink']).parse(req.body.action) === 'unlink';
  const wid = unlink ? null : id.parse(req.body.workout);
  await transaction(async (db) => {
    await db.query('SELECT id FROM athletes WHERE id=$1 FOR UPDATE', [uid]);
    const [w] = !wid
      ? []
      : await rows<Workout>(
          `SELECT w.* FROM workouts w JOIN goals g ON w.goal=g.id
       WHERE w.athlete=$1 AND w.id=$2 AND g.active AND w.kind!='rest'
       AND w.status IN ('planned','done') AND w.day<=$3 FOR UPDATE OF w`,
          [uid, wid, res.locals.now],
          db,
        );
    if (wid && !w) throw new Problem('Workout unavailable.', 404);
    const updated = await rows(
      `UPDATE strava_cache SET reviewed=true,excluded=false,workout=$3
       WHERE athlete=$1 AND cache_id=$2 AND sport IN ('Run','TrailRun','VirtualRun') AND expires>now() RETURNING cache_id`,
      [uid, cache, wid],
      db,
    );
    if (!updated.length) throw new Problem('Activity unavailable.', 404);
    if (w?.status === 'planned') {
      const { day, kind, description, meters, seconds } = w;
      await revise(
        db,
        uid,
        w.id,
        { day, kind, description, meters, seconds },
        'done',
        'Athlete confirmed completion',
      );
    }
  });
  res.redirect(303, '/activities#strava-' + cache);
});
router.post('/cached/:id', async (req, res) => {
  if (!comparisonAllowed()) throw new Problem('Comparison unavailable', 403);
  const uid = req.session.uid!,
    cache = id.parse(req.params.id);
  const wid = req.body.workout ? id.parse(req.body.workout) : null;
  const action = z.enum(['include', 'exclude']).parse(req.body.action);
  await transaction(async (db) => {
    await db.query('SELECT id FROM athletes WHERE id=$1 FOR UPDATE', [uid]);
    const updated = await rows(
      `UPDATE strava_cache sc SET reviewed=true,excluded=$3,workout=$4 WHERE sc.athlete=$1 AND cache_id=$2 AND sport IN ('Run','TrailRun','VirtualRun') AND expires>now()
 AND EXISTS (SELECT 1 FROM connections WHERE athlete=$1 AND comparison)
 AND ($4::int IS NULL OR EXISTS (SELECT 1 FROM workouts w JOIN goals g ON g.id=w.goal WHERE w.athlete=$1 AND w.id=$4 AND g.active AND w.kind!='rest' AND w.status IN ('planned','done') AND w.day<=$5)) RETURNING cache_id`,
      [uid, cache, action === 'exclude', wid, res.locals.now],
      db,
    );
    if (!updated.length) throw new Problem('Activity or workout unavailable.', 404);
  });
  res.redirect(303, '/activities#strava-' + cache);
});
router.post('/activities', async (req, res) => {
  const uid = req.session.uid!;
  let input: unknown[] = [req.body];
  if (req.body.csv !== undefined) {
    try {
      input = parse(z.string().parse(req.body.csv), {
        columns: true,
        trim: true,
        skip_empty_lines: true,
        bom: true,
      });
    } catch {
      throw new Problem('Check CSV formatting.');
    }
    if (!input.length || input.length > 200) throw new Problem('Import between 1 and 200 runs.');
  }
  await transaction(async (db) => {
    await db.query('SELECT id FROM athletes WHERE id=$1 FOR UPDATE', [uid]);
    for (const value of input) {
      const r = run.parse(value);
      r.shared = req.body.shared === 'yes';
      if (r.day > res.locals.now) throw new Problem('Log only completed activities.');
      const key =
        req.body.csv !== undefined ? z.object({ id: z.string().min(1).max(100) }).parse(value).id : null;
      await record(db, uid, r, key);
    }
  });
  res.redirect(303, '/activities');
});
router.post('/activities/:id', async (req, res) => {
  const uid = req.session.uid!,
    aid = id.parse(req.params.id);
  const action = z.enum(['save', 'exclude', 'delete']).parse(req.body.action);
  await transaction(async (db) => {
    await db.query('SELECT id FROM athletes WHERE id=$1 FOR UPDATE', [uid]);
    if (action === 'delete') await db.query('DELETE FROM activities WHERE athlete=$1 AND id=$2', [uid, aid]);
    else {
      const r = run.parse(req.body);
      const wid = req.body.workout ? id.parse(req.body.workout) : null;
      if (r.day > res.locals.now) throw new Problem('Check activity date.');
      const updated = await rows(
        `UPDATE activities SET day=$3,kind=$4,meters=$5,seconds=$6,effort=$7,workout=$8,excluded=$9,reviewed=true,title=$11,elevation=$12,shared=$13 WHERE athlete=$1 AND id=$2 AND ($8::int IS NULL OR EXISTS(SELECT 1 FROM workouts w JOIN goals g ON g.id=w.goal WHERE w.id=$8 AND w.athlete=$1 AND active AND w.status NOT IN ('archived','skipped') AND w.kind!='rest' AND w.day<=$10)) RETURNING id`,
        [
          uid,
          aid,
          r.day,
          r.kind,
          r.meters,
          r.seconds,
          r.effort,
          wid,
          action === 'exclude',
          res.locals.now,
          r.title,
          r.elevation,
          r.shared,
        ],
        db,
      );
      if (!updated.length) throw new Problem('Check the selected run and workout.', 404);
    }
  });
  res.redirect(303, '/activities');
});
export default router;
