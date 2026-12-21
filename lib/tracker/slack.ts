import { slackEnabled, type Entry, type Leader } from './data';
import { renderRoutePng } from './map';

export class SlackSyncDisabled extends Error {}

// A long sync or map render may have started before an administrator changed the settings.
async function checkSlack(activityDay?: string) {
  if (!(await slackEnabled(activityDay))) throw new SlackSyncDisabled();
}

export class SlackDeliveryUncertainError extends Error {
  constructor() {
    super('Slack delivery could not be confirmed; do not automatically resend');
  }
}

async function slackApi(
  token: string,
  method: string,
  params: Record<string, unknown> | URLSearchParams,
  activityDay?: string,
): Promise<Record<string, unknown>> {
  await checkSlack(activityDay);
  let data: Record<string, unknown>;
  try {
    const res = await fetch(`https://slack.com/api/${method}`, {
      signal: AbortSignal.timeout(10000),
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        ...(params instanceof URLSearchParams ? {} : { 'Content-Type': 'application/json; charset=utf-8' }),
      },
      body: params instanceof URLSearchParams ? params : JSON.stringify(params),
      redirect: 'error',
    });
    if (!res.ok) throw new SlackDeliveryUncertainError();
    data = (await res.json()) as Record<string, unknown>;
  } catch {
    throw new SlackDeliveryUncertainError();
  }
  if (data?.ok !== true && data?.ok !== false) throw new SlackDeliveryUncertainError();
  if (!data.ok) {
    throw new Error(`Slack API ${method} failed: ${String(data.error)}`);
  }
  return data;
}

export async function postSlackMessage(
  token: string,
  channelId: string,
  text: string,
  blocks?: unknown[],
  activityDay?: string,
): Promise<void> {
  await slackApi(
    token,
    'chat.postMessage',
    {
      channel: channelId,
      text,
      ...(blocks ? { blocks } : {}),
      unfurl_links: false,
      ...(!blocks && { unfurl_media: false, mrkdwn: false }),
    },
    activityDay,
  );
}

function formatDistance(meters: number): string {
  return `${(meters / 1000).toFixed(2)} km`;
}

function formatDuration(totalSeconds: number): string {
  const h = Math.floor(totalSeconds / 3600);
  const m = Math.floor((totalSeconds % 3600) / 60);
  const s = totalSeconds % 60;
  if (h > 0) return `${h}h ${m}m ${s}s`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

function formatPace(meters: number, seconds: number): string | null {
  if (meters < 100 || seconds <= 0) return null;
  // Round total seconds first, then split — avoids results like "5:60".
  const secPerKm = Math.round(seconds / (meters / 1000));
  const m = Math.floor(secPerKm / 60);
  const s = secPerKm % 60;
  return `${m}:${String(s).padStart(2, '0')} /km`;
}

export function mapOrigin(env: NodeJS.ProcessEnv = process.env) {
  const replit = env.REPLIT_DOMAINS?.split(',')[0]?.trim() || env.REPLIT_DEV_DOMAIN;
  const base =
    env.SLACK_MAP_BASE_URL?.trim() ||
    (env.APP_URL?.startsWith('https://') ? env.APP_URL : replit && 'https://' + replit);
  const url = base && URL.parse(base);
  if (!url || url.protocol !== 'https:' || ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) return;
  return url.origin;
}

// Keep Slack's control sequences separate from athlete-provided text.
export function escapeSlack(value: string) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}
function shortName(fullName: string) {
  const parts = fullName.trim().split(/\s+/);
  if (parts.length < 2) return fullName.trim();
  return parts.slice(0, -1).join(' ') + ' ' + parts.at(-1)![0] + '.';
}

export type SlackActivity = Entry & {
  distance_meters?: number | null;
  elevation_gain_meters?: number | null;
  route?: string | null;
};

export function activityMessage(r: SlackActivity, fileId?: string) {
  const meters = r.distance_meters ?? r.meters;
  const elevation = r.elevation_gain_meters ?? r.elevation;
  const stats = [formatDistance(meters), formatDuration(r.seconds)];
  const pace = formatPace(meters, r.seconds);
  if (pace) stats.push(pace);
  if (elevation != null && elevation > 0) stats.push(Math.round(elevation) + ' m elevation');
  if (r.external_id) {
    const epoch = Math.floor(r.started.getTime() / 1000);
    stats.push(`<!date^${epoch}^{date_short_pretty} at {time}|${r.started.toUTCString()}>`);
  } else {
    // Local diary entries have a synthetic noon sorting key, not a recorded start time.
    stats.push(r.day);
  }
  const athlete = escapeSlack(shortName(r.name));
  const sport = escapeSlack(r.sport.toLowerCase());
  const title = escapeSlack(r.title || 'Untitled activity');
  const text = `${athlete} just logged a ${sport}: ${title} — ${stats.join(' | ')}`;
  const link = r.external_id ? 'https://www.strava.com/activities/' + r.external_id : null;
  const titleText = `:athletic_shoe: *${athlete}* just logged a ${sport}\n*${link ? '<' + link + '|' + title + '>' : title}*`;
  const blocks: unknown[] = [
    { type: 'section', text: { type: 'mrkdwn', text: titleText } },
    { type: 'context', elements: [{ type: 'mrkdwn', text: stats.join('  •  ') }] },
  ];
  if (link) {
    const base = mapOrigin();
    if (r.map_key && (base || fileId)) {
      blocks.push({
        type: 'image',
        ...(fileId ? { slack_file: { id: fileId } } : { image_url: base + '/api/map/' + r.map_key + '.png' }),
        alt_text: 'Route map for ' + r.title,
      });
    }
    blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: `<${link}|View on Strava →>` }] });
  }
  return { text, blocks };
}

// Without a public web origin, embed the same PNG by Slack file ID. Completing
// privately avoids a separate file post and keeps the run in a single message.
async function uploadMap(token: string, route: string, activityDay: string) {
  const png = await renderRoutePng(route);
  const upload = await slackApi(
    token,
    'files.getUploadURLExternal',
    new URLSearchParams({
      filename: 'route.png',
      length: String(png.length),
    }),
    activityDay,
  );
  const url = new URL(String(upload.upload_url));
  if (url.origin !== 'https://files.slack.com' || typeof upload.file_id !== 'string')
    throw Error('Invalid upload');
  await checkSlack(activityDay);
  const response = await fetch(url.href, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: new Uint8Array(png),
    redirect: 'error',
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw Error('Route upload failed');
  await slackApi(
    token,
    'files.completeUploadExternal',
    new URLSearchParams({
      files: JSON.stringify([{ id: upload.file_id, title: 'Route map' }]),
    }),
    activityDay,
  );
  return upload.file_id;
}

export async function postActivity(token: string, channel: string, r: SlackActivity) {
  let fileId: string | undefined;
  if (r.external_id && r.map_key && r.route && !mapOrigin()) {
    try {
      fileId = await uploadMap(token, r.route, r.day);
    } catch (error) {
      if (error instanceof SlackSyncDisabled) throw error;
      console.warn('Route image unavailable. Check SLACK_MAP_BASE_URL or bot files:write permission.');
    }
  }
  const message = activityMessage(r, fileId);
  await postSlackMessage(token, channel, message.text, message.blocks, r.day);
}

type WeeklyResults = { start: Date; end: Date; ranking: Leader[] };
const leaderboardTitle = 'Weekly running leaderboard';
const emptyWindow = 'No runs were recorded in this window.';
const medals = ['🥇', '🥈', '🥉'];
const medalNames = ['first_place_medal', 'second_place_medal', 'third_place_medal'];
const berlin = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/Berlin',
  dateStyle: 'medium',
  timeStyle: 'short',
});

export function recapPreview({ start, end, ranking }: WeeklyResults) {
  return {
    title: leaderboardTitle,
    period: `${berlin.format(start)}–${berlin.format(end)} Europe/Berlin`,
    emptyWindow,
    runners: ranking.map((r, i) => ({
      name: shortName(r.name),
      medal: medals[i],
      stats: ` — ${formatDistance(r.meters)} (${r.runs} ${r.runs === 1 ? 'run' : 'runs'})`,
    })),
  };
}

export function recap(results: WeeklyResults) {
  const { title, period, runners } = recapPreview(results);
  const lines = runners.map(
    ({ name, medal, stats }, i) => `${i + 1}. ${escapeSlack(name)}${medal ? ' ' + medal : ''}${stats}`,
  );
  const text = `:trophy: *${title}*\n_Window: ${period}_\n${lines.join('\n') || emptyWindow}`;
  const blocks: unknown[] = [
    { type: 'header', text: { type: 'plain_text', text: title } },
    { type: 'context', elements: [{ type: 'mrkdwn', text: `*Window:* ${period}` }] },
  ];
  if (runners.length) {
    const items = runners.map(({ name, stats }, i) => {
      const elements: unknown[] = [{ type: 'text', text: name }];
      if (medalNames[i]) elements.push({ type: 'text', text: ' ' }, { type: 'emoji', name: medalNames[i] });
      elements.push({ type: 'text', text: stats });
      return { type: 'rich_text_section', elements };
    });
    // Strava-Sync separates the podium and continues numbering from fourth place.
    const lists: unknown[] = [{ type: 'rich_text_list', style: 'ordered', elements: items.slice(0, 3) }];
    if (items.length > 3)
      lists.push({ type: 'rich_text_list', style: 'ordered', offset: 3, elements: items.slice(3) });
    blocks.push({ type: 'rich_text', elements: lists });
  } else {
    blocks.push({ type: 'section', text: { type: 'mrkdwn', text: emptyWindow } });
  }
  return { text, blocks };
}
