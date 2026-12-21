import ejs from 'ejs';
import { escapeSlack } from './tracker/slack';

export type CoachUpdate = {
  day: string;
  body: string | null;
  recovery: string | null;
  status?: string | null;
};

function details({ day, body, recovery, status }: CoachUpdate, origin: string) {
  // The worker has already selected the runner's calendar day.
  const date = new Intl.DateTimeFormat('en-GB', { dateStyle: 'full', timeZone: 'UTC' }).format(new Date(day));
  return {
    date,
    status: body && status && status !== 'No status' ? 'Training status · ' + status : null,
    title: recovery ? 'Recovery check' : 'Daily progress',
    recovery,
    body,
    coach: new URL('/coach#daily', origin).href,
    settings: new URL('/coach/notifications', origin).href,
  };
}

// Inline styles keep the review readable in mail clients that strip the document head.
const renderEmail = ejs.compile(String.raw`<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Stride Coach · <%= title %></title></head>
<body style="margin:0;background:#f2f6fb;color:#101d31;font-family:Arial,Helvetica,sans-serif">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:580px;background:#fff;border-radius:12px;overflow:hidden">
<tr><td style="background:#101d31;color:#fff;padding:22px 26px;border-top:5px solid #347fec">
  <strong style="font-size:23px;font-style:italic">Stride</strong><span style="color:#bbd9ff;font-size:18px"> &nbsp;Coach</span>
</td></tr>
<tr><td style="padding:28px 26px;overflow-wrap:anywhere">
  <p style="margin:0 0 8px;color:#506178;font-size:14px"><%= date %></p>
  <h1 style="font-size:28px;line-height:34px;margin:0 0 20px"><%= title %></h1>
  <% if (status) { %><p style="margin:0 0 16px;font-weight:bold;color:#075bb9;font-size:17px"><%= status %></p><% } %>
  <% if (recovery) { %>
    <p style="margin:0 0 22px;padding:16px;background:#fff3e7;color:#743416;border-left:4px solid #be4822;font-size:17px;line-height:26px"><%= recovery %></p>
    <% if (body) { %><h2 style="margin:0 0 10px;font-size:20px">Daily review</h2><% } %>
  <% } %>
  <% for (const paragraph of paragraphs) { %>
    <p style="margin:0 0 16px;font-size:17px;line-height:27px"><% paragraph.split('\n').forEach((line,i) => { %><% if (i) { %><br><% } %><%= line %><% }) %></p>
  <% } %>
  <a href="<%= coach %>" style="display:inline-block;background:#075bb9;color:#fff;font-size:16px;font-weight:bold;text-decoration:none;padding:14px 20px;border-radius:6px;margin-top:8px">Open Coach in Stride →</a>
</td></tr>
<tr><td style="border-top:1px solid #dfe6ee;padding:18px 26px;font-size:14px">
  <a href="<%= settings %>" style="color:#506178">Manage notifications</a>
</td></tr></table>
</td></tr></table></body></html>`);

export function coachEmail(update: CoachUpdate, origin: string) {
  const data = details(update, origin);
  const { date, title, body, recovery, coach, settings } = data;
  const paragraphs = body?.trim().split(/\r?\n\s*\r?\n/) ?? [];
  const text = [
    'Stride Coach · ' + title,
    date,
    data.status,
    recovery,
    recovery && body && 'Daily review',
    body,
    'Open Coach in Stride → ' + coach,
    'Manage notifications · ' + settings,
  ]
    .filter(Boolean)
    .join('\n\n');
  return { subject: 'Coach · ' + title, text, html: renderEmail({ ...data, paragraphs }) };
}

// Keep coaching text out of Slack markup and respect the 3,000 character section limit after escaping.
function sections(value: string) {
  const chunks: string[] = [];
  let chunk = '';
  for (const character of value) {
    const escaped = escapeSlack(character);
    if (chunk.length + escaped.length > 3000) {
      chunks.push(chunk);
      chunk = '';
    }
    chunk += escaped;
  }
  if (chunk.trim()) chunks.push(chunk);
  return chunks.map((text) => ({ type: 'section', text: { type: 'plain_text', text } }));
}

export function coachSlack(update: CoachUpdate, origin: string) {
  const { date, title, body, recovery, coach, settings, status } = details(update, origin);
  const blocks = [
    { type: 'header', text: { type: 'plain_text', text: 'Stride Coach · ' + title } },
    { type: 'context', elements: [{ type: 'plain_text', text: date }] },
    ...(status ? sections(status) : []),
    ...(recovery ? sections(recovery) : []),
    ...(recovery && body ? [{ type: 'section', text: { type: 'mrkdwn', text: '*Daily review*' } }] : []),
    ...(body ? sections(body) : []),
    { type: 'divider' },
    {
      type: 'context',
      elements: [
        {
          type: 'mrkdwn',
          text: `<${coach}|Open Coach in Stride →>   ·   <${settings}|Manage notifications>`,
        },
      ],
    },
  ];
  // Keep the notification preview short and leave personal details inside the DM.
  return { text: `Stride Coach · ${title} · ${date}\nOpen Coach in Stride → ${coach}`, blocks };
}
