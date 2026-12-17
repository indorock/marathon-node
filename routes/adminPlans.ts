import { Router } from 'express';
import { z } from 'zod';
import { rows } from '../db/pg';
import type { Template, StoredPlan } from '../db/templates';
import { Problem } from '../lib/auth';
import { id, measures } from '../lib/plan';

const plans = Router();
const planPath = (name: string) => '/admin/plans/' + encodeURIComponent(name);
const conflict = () =>
  new Problem('This plan changed. Reload the plan and review the latest version before saving.', 409);

async function getPlan(name: string) {
  const [plan] = await rows<StoredPlan>('SELECT * FROM templates WHERE name=$1', [name]);
  if (!plan) throw new Problem('Training plan not found.', 404);
  return plan;
}

function workoutTypes(plan: Template) {
  return [
    ...new Set([
      ...plan.info.map((item) => item.type),
      ...plan.weeks.flatMap((w) => w.days.map((d) => d.activity_type)),
      'easy',
      'tempo',
      'long',
      'intervals',
      'rest',
      'race',
    ]),
  ];
}

plans.get('/', async (req, res) => {
  const templates =
    await rows(`SELECT name,full_name,distance,enabled,revision,jsonb_array_length(weeks) AS length
    FROM templates ORDER BY distance,full_name,name`);
  res.render('admin-plans', {
    templates,
    planPath,
    changed: templates.find((t) => t.name === req.query.changed),
  });
});

plans.post('/:name/availability', async (req, res) => {
  const { revision, enabled } = z
    .object({ revision: id, enabled: z.enum(['true', 'false']) })
    .parse(req.body);
  const updated = await rows(
    `UPDATE templates SET enabled=$2,revision=revision+1,admin_edited=true
    WHERE name=$1 AND revision=$3 RETURNING name`,
    [req.params.name, enabled === 'true', revision],
  );
  if (!updated.length) {
    await getPlan(req.params.name);
    throw conflict();
  }
  res.redirect(
    303,
    '/admin/plans?changed=' +
      encodeURIComponent(req.params.name) +
      '#plan-' +
      encodeURIComponent(req.params.name),
  );
});

plans.get('/:name', async (req, res) => {
  const plan = await getPlan(req.params.name);
  res.render('admin-plan', { plan, planPath, types: workoutTypes(plan), saved: req.query.saved === '1' });
});

const metadata = z.object({
  revision: id,
  full_name: z.string().trim().min(1).max(240),
  km: z.coerce.number().min(0.1).max(1000),
  source_url: z.union([z.literal(''), z.url({ protocol: /^https?$/ })]).refine((url) => url.length <= 2048),
  enabled: z.literal('on').optional(),
});
const description = z.string().trim().min(1).max(1000);
const guide = z
  .string()
  .trim()
  .max(5000)
  .transform((text) => text.replace(/\r\n/g, '\n'));

plans.post('/:name', async (req, res) => {
  const plan = await getPlan(req.params.name);
  const values = metadata.parse(req.body);
  if (values.revision !== plan.revision) throw conflict();
  const types = workoutTypes(plan);
  const activity = z.enum(types);
  // Only accept fields for the existing weeks and days. Keep imported order and numbering.
  const weeks = plan.weeks.map((week, i) => ({
    ...week,
    days: week.days.map((day, j) => {
      const key = i + '_' + j;
      const activity_type = activity.parse(req.body['type_' + key]);
      const text = description.parse(req.body['day_' + key]);
      const last = i === plan.weeks.length - 1 && j === week.days.length - 1;
      if (last && activity_type !== 'race' && activity_type !== day.activity_type)
        throw new Problem('The final day must be race day.');
      const { meters, seconds } = measures(text);
      if ((meters ?? 0) > 1000000 || (seconds ?? 0) > 86400)
        throw new Problem('Check the distance or time in week ' + (i + 1) + ', day ' + (j + 1) + '.');
      return { ...day, activity_type, description: text };
    }),
  }));
  const info = types.flatMap((type, i) => {
    const text = guide.parse(req.body['guide_' + i]);
    return text ? [{ type, description: text }] : [];
  });
  const result = await rows(
    `UPDATE templates SET full_name=$2,distance=$3,source_url=$4,enabled=$5,
    weeks=$6,info=$7,revision=revision+1,admin_edited=true WHERE name=$1 AND revision=$8 RETURNING name`,
    [
      plan.name,
      values.full_name,
      Math.round(values.km * 1000),
      values.source_url || null,
      !!values.enabled,
      JSON.stringify(weeks),
      JSON.stringify(info),
      values.revision,
    ],
  );
  if (!result.length) throw conflict();
  res.redirect(303, planPath(plan.name) + '?saved=1');
});

export default plans;
