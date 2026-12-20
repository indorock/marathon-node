import { OAuth2Client } from 'google-auth-library';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Express, Request } from 'express';
import { rows } from '../db/pg';

declare module 'express-session' {
  interface SessionData {
    uid?: number;
    invitation?: { digest: string; until: number };
    csrf: string;
    google?: { state: string; nonce: string; until: number; inviteDigest?: string };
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
  if (!isMember(sub)) throw new Problem('This Stride community is for invited members only.', 403);
}
function inviteToken() {
  return process.env.INVITE_TOKEN?.trim();
}
export function inviteUrl() {
  const value = inviteToken();
  if (!value) return;
  const url = new URL('/join', origin);
  url.searchParams.set('token', value);
  return url.href;
}
function digest(value: string) {
  return createHash('sha256').update(value).digest();
}

function saveSession(req: Request) {
  return new Promise<void>((resolve, reject) =>
    req.session.save((error) => (error ? reject(error) : resolve())),
  );
}

export function authentication(app: Express, identity: typeof google) {
  app.get('/join', async (req, res) => {
    const expected = inviteToken();
    const supplied = req.query.token;
    delete req.session.invitation;
    if (!expected || typeof supplied !== 'string' || !timingSafeEqual(digest(supplied), digest(expected)))
      throw new Problem('This invitation is invalid. Ask an administrator for a new link.', 403);
    if (req.session.uid) return res.render('login', { joining: true, signedIn: true });
    // Keep the reusable link out of OAuth URLs, form fields and session storage.
    req.session.invitation = { digest: digest(expected).toString('hex'), until: Date.now() + 600000 };
    await saveSession(req);
    res.render('login', { joining: true });
  });
  app.get('/login', (_, res) => res.render('login', { joining: false }));
  app.post('/auth/google', async (req, res) => {
    const state = token(),
      nonce = token();
    const invitation = req.session.invitation;
    delete req.session.invitation;
    const joining = req.body.joining === 'yes';
    if (joining && (!invitation || invitation.until < Date.now()))
      throw new Problem('Invitation expired. Open your invitation link again.', 403);
    req.session.google = {
      state,
      nonce,
      until: Date.now() + 600000,
      inviteDigest: joining ? invitation?.digest : undefined,
    };
    const url = identity.url(state, nonce);
    await saveSession(req);
    res.redirect(303, url);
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
    // Recheck the token after Google returns so rotation also revokes pending signups.
    const expected = inviteToken();
    const invited = expected && entry.inviteDigest === digest(expected).toString('hex');
    const [user] = await rows<{ id: number }>(
      invited
        ? 'INSERT INTO athletes(google_sub,name) VALUES($1,$2) ON CONFLICT(google_sub) DO UPDATE SET google_sub=excluded.google_sub RETURNING id'
        : 'SELECT id FROM athletes WHERE google_sub=$1',
      invited ? [profile.sub, profile.name] : [profile.sub],
    );
    if (!user) throw new Problem('New accounts require an invitation. Ask an administrator for a link.', 403);
    await new Promise<void>((ok, fail) => req.session.regenerate((e) => (e ? fail(e) : ok())));
    req.session.uid = user.id;
    req.session.csrf = token();
    await saveSession(req);
    res.redirect(303, invited ? '/activities#strava' : '/');
  });
  app.use(async (req, res, next) => {
    if (!req.session.uid) return res.redirect(303, '/login');
    const [user] = await rows(
      'SELECT id,name,zone,units,weekly_m,available,google_sub,chat_consent FROM athletes WHERE id=$1',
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
