import 'dotenv/config';
import { z } from 'zod';

const flag = z.stringbool({ truthy: ['true', '1'], falsy: ['false', '0'] }).default(true);
const channelId = z
  .string()
  .trim()
  .regex(/^(?:[CG][A-Za-z0-9]+)?$/)
  .optional();
const schema = z.object({
  SLACK_CHANNEL_ID: channelId,
  SLACK_CHANNEL_NAME: z.string().trim().optional(),
  SLACK_TEST_CHANNEL_ID: channelId,
  STRAVA_RUNS_ONLY: flag,
  STRAVA_POLLING_ENABLED: flag,
  STRAVA_POLL_INTERVAL_MINUTES: z.coerce.number().int().min(2).max(60).default(10),
});

// The token stays server-side. Only display-safe settings may reach templates.
export function trackerConfig(env: NodeJS.ProcessEnv = process.env) {
  const result = schema.safeParse(env);
  if (!result.success)
    throw Error(
      'Invalid tracker environment variables: ' + result.error.issues.map((i) => i.path.join('.')).join(', '),
    );
  const values = result.data;
  const channel = values.SLACK_CHANNEL_ID || null;
  return {
    channel,
    channel_name: channel ? values.SLACK_CHANNEL_NAME?.replace(/^#/, '') || channel : null,
    testChannel: values.SLACK_TEST_CHANNEL_ID || null,
    enabled: values.STRAVA_POLLING_ENABLED,
    runs_only: values.STRAVA_RUNS_ONLY,
    minutes: values.STRAVA_POLL_INTERVAL_MINUTES,
  };
}
