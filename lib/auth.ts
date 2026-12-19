import { OAuth2Client } from 'google-auth-library';
import { randomBytes } from 'node:crypto';
import type { Express } from 'express';
import { rows } from '../db/pg';

declare module 'express-session' {
  interface SessionData {
    uid?: number;
    joining?: boolean;
    csrf: string;
    google?: { state: string; nonce: string; until: number };
  }
}
export const token = () => randomBytes(32).toString('hex');
export const origin = process.env.APP_URL || 'http://localhost:4000';
const googleCallbackPath = '/auth/google/callback';
export class Problem extends Error {
  constructor(
    message: string,
    public status = 400,
  ) {
    super(message);
  }
}
function client() {
  const { GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET } = process.env;
  if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET)
    throw new Problem('Google sign-in needs configuration.', 503);
  return new OAuth2Client(GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, new URL(googleCallbackPath, origin).href);
}
export const google = {
  url: (state: string, nonce: string) =>
    client().generateAuthUrl({ scope: ['openid', 'profile'], state, nonce }),
  async verify(code: string, nonce: string) {
    const auth = client();
    const { tokens } = await auth.getToken(code);
    const payload = (
      await auth.verifyIdToken({ idToken: tokens.id_token!, audience: process.env.GOOGLE_CLIENT_ID })
    ).getPayload();
    if (!payload?.sub || payload.nonce !== nonce) throw new Problem('Invalid sign-in', 403);
    return { sub: payload.sub, name: payload.name || 'Runner' };
  },
};
export function isMember(sub: string) {
  const members = process.env.MEMBER_GOOGLE_SUBS?.trim();
  return Boolean(sub && (!members || members.split(',').some((id) => id.trim() === sub)));
}
function requireMembership(sub: string) {
  if (!isMember(sub))
    throw new Problem('This Stride community is for invited members only.', 403);
}
export function authentication(app: Express, identity: typeof google) {
  app.get('/join', (req, res) => {
    if (req.session.uid) return res.redirect(303, '/activities#strava');
    req.session.joining = true;
    res.redirect(303, '/login');
  });
  app.get('/login', (_, res) => res.render('login'));
  app.post('/auth/google', (req, res) => {
    const state = token(),
      nonce = token();
    req.session.google = { state, nonce, until: Date.now() + 600000 };
    res.redirect(303, identity.url(state, nonce));
  });
  app.get(googleCallbackPath, async (req, res) => {
    const entry = req.session.google;
    delete req.session.google;
    if (
      !entry ||
      entry.until < Date.now() ||
      entry.state !== req.query.state ||
      typeof req.query.code !== 'string'
    )
      throw new Problem('Sign-in expired. Please try again.', 403);
    const profile = await identity.verify(req.query.code, entry.nonce).catch(() => {
      throw new Problem('Google sign-in failed. Please try again.', 403);
    });
    requireMembership(profile.sub);
    const [user] = await rows(
      'INSERT INTO athletes(google_sub,name) VALUES($1,$2) ON CONFLICT(google_sub) DO UPDATE SET google_sub=excluded.google_sub RETURNING id',
      [profile.sub, profile.name],
    );
    const joining = req.session.joining;
    await new Promise<void>((ok, fail) => req.session.regenerate((e) => (e ? fail(e) : ok())));
    req.session.uid = user.id;
    req.session.csrf = token();
    res.redirect(303, joining ? '/activities#strava' : '/');
  });
  app.use(async (req, res, next) => {
    if (!req.session.uid) return res.redirect(303, '/login');
    const [user] = await rows(
      'SELECT id,name,zone,units,weekly_m,available,google_sub FROM athletes WHERE id=$1',
      [req.session.uid],
    );
    if (!user) return res.redirect(303, '/login');
    const { google_sub, ...athlete } = user;
    requireMembership(google_sub);
    res.locals.user = athlete;
    res.locals.accountId = google_sub;
    res.locals.isAdmin =
      Boolean(google_sub) &&
      (process.env.ADMIN_GOOGLE_SUBS || '').split(',').some((id) => id.trim() === google_sub);
    next();
  });
  app.post('/logout', (req, res, next) =>
    req.session.destroy((e) => (e ? next(e) : res.clearCookie('stride').redirect(303, '/login'))),
  );
}
