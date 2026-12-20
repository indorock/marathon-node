import { trackerAdmin } from './tracker';
import { Router } from 'express';
import { Problem } from '../lib/auth';
import { coachSettings, selectModel } from '../lib/models';
import { stravaProviderAllowed } from '../lib/aiCoach';
import plans from './adminPlans';

const admin = Router();
admin.use((_req, res, next) => {
  if (!res.locals.isAdmin) throw new Problem('Administrator access required.', 403);
  next();
});
admin.use('/tracker', trackerAdmin);
admin.use('/plans', plans);
admin.get('/', (_req, res) => res.redirect(303, '/admin/settings'));
admin.get('/settings', (_req, res) => res.render('admin-settings'));
admin.get('/coach', async (req, res) => {
  res.render('admin-coach', {
    ...(await coachSettings()),
    stravaProviderAllowed,
    saved: req.query.saved === '1',
  });
});
admin.post('/coach', async (req, res) => {
  await selectModel(req.body.model);
  res.redirect(303, '/admin/coach?saved=1');
});
export default admin;
