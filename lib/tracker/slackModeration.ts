import { trackerConfig } from './config';

export type SlackPost = { channel: string; ts: string; link: string };

export class ModerationError extends Error {}

// Moderation is independent of outgoing sync. Never fetch the URL pasted by an admin.
function parsePost(link: string): SlackPost {
  const match =
    /^https:\/\/([a-z0-9-]+\.slack\.com)\/archives\/([CG][A-Z0-9]+)\/p(\d{10})(\d{6})\/?(?:\?[^\s#]*)?$/.exec(
      link,
    );
  if (!match) throw new ModerationError('Use Copy link on a message in Slack and paste the full link here.');
  const [, host, channel, seconds, micros] = match;
  const ts = seconds + '.' + micros;
  return { channel, ts, link: `https://${host}/archives/${channel}/p${seconds}${micros}` };
}

async function slackRequest(post: SlackPost, method: 'chat.getPermalink' | 'chat.delete') {
  const token = process.env.SLACK_BOT_TOKEN;
  if (!token?.startsWith('xoxb-')) throw new ModerationError('Configure a Slack bot token to manage posts.');
  if (trackerConfig().channel !== post.channel)
    throw new ModerationError('Choose a message from the configured Slack channel.');
  const review = method === 'chat.getPermalink';
  const url = new URL('https://slack.com/api/' + method);
  if (review) url.search = new URLSearchParams({ channel: post.channel, message_ts: post.ts }).toString();
  const failure = review
    ? 'Could not verify the message with Slack. Check the link and try again.'
    : 'Could not confirm deletion. Check the message in Slack before trying again.';
  let result;
  try {
    const response = await fetch(url.href, {
      method: review ? 'GET' : 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json; charset=utf-8' },
      body: review ? undefined : JSON.stringify({ channel: post.channel, ts: post.ts }),
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) throw Error();
    result = await response.json();
  } catch {
    throw new ModerationError(failure);
  }
  if (result?.error === 'message_not_found')
    throw new ModerationError('Slack could not find this message. It may already be deleted.');
  if (result?.error === 'cant_delete_message')
    throw new ModerationError('Slack refused deletion. Stride can only delete its own bot messages.');
  if (result?.ok !== true || result.channel !== post.channel) throw new ModerationError(failure);
  if (review) {
    if (typeof result.permalink !== 'string' || parsePost(result.permalink).link !== post.link)
      throw new ModerationError('The link does not match the message in the configured Slack workspace.');
  } else if (result.ts !== post.ts) throw new ModerationError(failure);
}

export async function reviewSlackPost(link: string) {
  const post = parsePost(link);
  await slackRequest(post, 'chat.getPermalink');
  return post;
}

export async function deleteSlackPost(post: SlackPost) {
  await slackRequest(post, 'chat.delete');
}
