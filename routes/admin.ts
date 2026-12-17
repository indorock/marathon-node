import { Router } from 'express';
import { Problem } from '../lib/auth';
import { coachSettings, selectModel } from '../lib/models';
import plans from './adminPlans';

const admin = Router();
admin.use((_req, res, next) => {
  if (!res.locals.isAdmin) throw new Problem('Administrator access required.', 403);
  next();
});
admin.use('/plans', plans);
admin.get('/', async (req, res) => {
  res.render('admin', { ...(await coachSettings()), saved: req.query.saved === '1' });
});
admin.post('/coach', async (req, res) => {
  await selectModel(req.body.model);
  res.redirect(303, '/admin?saved=1');
});
export default admin;
