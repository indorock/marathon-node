import { z } from 'zod';
import { origin, Problem } from './auth';
import { decrypt, encrypt } from './credentials';
import { postSlackMessage } from './tracker/slack';
import { coachEmail, coachSlack, type CoachUpdate } from './coachMessage';

function emailApiKey() {
  return (
    process.env.COACH_EMAIL_RESEND_API_KEY?.trim() ||
    process.env.COACH_RESEND_API_KEY?.trim() ||
    process.env.RESEND_API_KEY?.trim()
  );
}

export function emailReady() {
  return Boolean(emailApiKey() && process.env.COACH_EMAIL_FROM?.trim());
}

export class EmailDeliveryError extends Problem {
  constructor(readonly providerStatus?: number) {
    super('Email could not be confirmed. Try again in a minute.', 503);
  }
}

export async function email(
  to: string,
  subject: string,
  content: string | { text: string; html: string },
  idempotencyKey?: string,
) {
  if (!emailReady()) throw new Problem('Coach email is unavailable.', 503);
  let providerStatus: number | undefined;
  try {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + emailApiKey(),
        'Content-Type': 'application/json',
        ...(idempotencyKey && { 'Idempotency-Key': idempotencyKey }),
      },
      body: JSON.stringify({
        from: process.env.COACH_EMAIL_FROM,
        to: [to],
        subject,
        ...(typeof content === 'string' ? { text: content } : content),
      }),
      signal: AbortSignal.timeout(10000),
      redirect: 'error',
    });
    if (response.ok && (await response.json()).id) return;
    if (!response.ok) providerStatus = response.status;
  } catch {
    // Keep service responses and addresses out of error pages and logs.
  }
  throw new EmailDeliveryError(providerStatus);
}

function slackKey() {
  return Buffer.from(process.env.SLACK_TOKEN_KEY || '', 'base64');
}
export function slackReady() {
  return Boolean(process.env.SLACK_CLIENT_ID && process.env.SLACK_CLIENT_SECRET && slackKey().length === 32);
}

const redirect_uri = new URL('/coach/slack/callback', origin).href;
export function authorizeSlack(state: string) {
  if (!slackReady()) throw new Problem('Coach Slack messages are unavailable.', 503);
  return (
    'https://slack.com/oauth/v2/authorize?' +
    new URLSearchParams({
      client_id: process.env.SLACK_CLIENT_ID!,
      scope: 'chat:write',
      redirect_uri,
      state,
    })
  );
}

const slackUser = z.string().regex(/^[UW][A-Z0-9]+$/);
export async function connectSlack(uid: number, code: string) {
  if (!slackReady()) throw new Problem('Coach Slack messages are unavailable.', 503);
  const auth = process.env.SLACK_CLIENT_ID + ':' + process.env.SLACK_CLIENT_SECRET;
  try {
    const response = await fetch('https://slack.com/api/oauth.v2.access', {
      method: 'POST',
      headers: { Authorization: 'Basic ' + Buffer.from(auth).toString('base64') },
      body: new URLSearchParams({ code, redirect_uri }),
      signal: AbortSignal.timeout(10000),
      redirect: 'error',
    });
    if (response.ok) {
      const grant = await response.json();
      if (
        grant.ok === true &&
        grant.access_token?.startsWith('xoxb-') &&
        grant.scope?.split(',').includes('chat:write')
      ) {
        return {
          user: slackUser.parse(grant.authed_user.id),
          workspace: z.string().parse(grant.team.name),
          credentials: encrypt(slackKey(), uid, grant.access_token),
        };
      }
    }
  } catch {
    // Do not surface OAuth tokens or remote errors.
  }
  throw new Problem('Could not connect Slack. Check workspace access and try again.', 502);
}

export async function notifyRunner(
  uid: number,
  channel: string,
  destination: string,
  credentials: string | null,
  update: CoachUpdate,
) {
  if (channel === 'email') {
    const { subject, text, html } = coachEmail(update, origin);
    return email(destination, subject, { text, html });
  }
  if (!slackReady() || !credentials) throw new Error('Slack unavailable');
  const { text, blocks } = coachSlack(update, origin);
  await postSlackMessage(decrypt(slackKey(), uid, credentials), slackUser.parse(destination), text, blocks);
}
