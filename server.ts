import 'express-async-errors';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import express, { type ErrorRequestHandler } from 'express';
import session from 'express-session';
import connect from 'connect-pg-simple';
import helmet from 'helmet';
import { ZodError } from 'zod';
import { pool } from './db/pg';
import { authentication, google, origin, token, Problem } from './lib/auth';
import index from './routes/index';
import { trackerConfig } from './lib/tracker/config';
import { hooks } from './routes/tracker';
import admin from './routes/admin';

export function createApp(identity = google) {
  trackerConfig();
  const app = express();
  app.locals.siteOrigin = new URL(origin).origin;
  const assets = createHash('sha256');
  for (const file of ['css/global.css', 'css/print.css', 'js/global.js']) {
    assets.update(readFileSync(new URL('./public/' + file, import.meta.url)));
  }
  app.locals.assetsVersion = assets.digest('hex').slice(0, 12);
  const secret = process.env.SESSION_SECRET;
  if (!secret || secret.length < 32) throw Error('Set SESSION_SECRET (32+ random characters)');
  const prod = process.env.NODE_ENV === 'production';
  if (process.env.TRUST_PROXY === '1') app.set('trust proxy', 1);
  app.set('view engine', 'ejs');
  app.set('views', fileURLToPath(new URL('./views/', import.meta.url)));
  // Chromium checks form-action again on the OAuth POST's cross-origin 303.
  // Only the page containing each form needs to allow its provider.
  const directives = { 'upgrade-insecure-requests': prod ? [] : null };
  app.use(helmet({ contentSecurityPolicy: { directives } }));
  const oauthPage = (provider: string) =>
    helmet.contentSecurityPolicy({ directives: { ...directives, 'form-action': ["'self'", provider] } });
  app.get(['/login', '/join'], oauthPage('https://accounts.google.com'));
  app.get(['/activities', '/coach'], oauthPage('https://www.strava.com'));
  app.get('/coach/notifications', oauthPage('https://slack.com'));
  app.use(express.static(fileURLToPath(new URL('./public/', import.meta.url))));
  app.use(hooks);
  // A full plan includes every day of training and the workout explanations.
  app.post('/admin/plans/:name', express.urlencoded({ extended: false, limit: '1mb' }));
  app.use(express.urlencoded({ extended: false, limit: '32kb' }));
  app.use(
    session({
      name: 'stride',
      secret,
      store: new (connect(session))({ pool }),
      resave: false,
      saveUninitialized: false,
      cookie: { httpOnly: true, sameSite: 'lax', secure: prod, maxAge: 7 * 86400000 },
    }),
  );
  app.use((req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    res.locals.csrf = req.session.csrf ??= token();
    if (req.method === 'POST' && req.body?._csrf !== req.session.csrf)
      throw new Problem('Form expired. Reload and retry.', 403);
    next();
  });
  app.get('/privacy', (_, res) => res.render('privacy', { support: process.env.SUPPORT_EMAIL }));
  authentication(app, identity);
  app.use('/admin', admin);
  app.use(index);
  app.use(() => {
    throw new Problem('Page not found.', 404);
  });
  const errors: ErrorRequestHandler = (err, _req, res, _next) => {
    const known = err instanceof Problem;
    const invalid = err instanceof ZodError;
    if (!known && !invalid) console.error('Request failed', err.code || err.name);
    res.status(known ? err.status : invalid ? 400 : 500).render('error', {
      message: known
        ? err.message
        : invalid
          ? 'Check the values in your form.'
          : 'Request failed. Please try again.',
    });
  };
  app.use(errors);
  return app;
}
