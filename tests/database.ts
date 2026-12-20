import 'dotenv/config';
import { randomBytes } from 'node:crypto';
import pg from 'pg';

// The application and session store share this per-run schema. Never truncate a caller's tables.
export async function testDatabase() {
  const url = process.env.TEST_DATABASE_URL;
  if (!url || !new URL(url).pathname.endsWith('_test') || url === process.env.DATABASE_URL)
    throw Error('Provide separate TEST_DATABASE_URL ending in _test');
  const schema = 'test_' + randomBytes(12).toString('hex');
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query('CREATE SCHEMA ' + schema);
  const isolated = new URL(url);
  isolated.searchParams.set('options', '-c search_path=' + schema);
  process.env.DATABASE_URL = isolated.toString();
  process.env.SESSION_SECRET = 'test-only-'.repeat(5);
  process.env.NODE_ENV = 'test';
  process.env.INVITE_TOKEN = 'fixture-invitation';
  delete process.env.STRAVA_COMPARISON_AGREEMENT;
  delete process.env.STRAVA_AI_PROVIDERS;
  for (const name of [
    'SLACK_CLIENT_ID',
    'SLACK_CLIENT_SECRET',
    'SLACK_TOKEN_KEY',
    'COACH_EMAIL_FROM',
    'COACH_EMAIL_RESEND_API_KEY',
    'COACH_RESEND_API_KEY',
    'RESEND_API_KEY',
    'GEMINI_API_KEY',
    'ANTHROPIC_API_KEY',
    'ADMIN_GOOGLE_SUBS',
    'MEMBER_GOOGLE_SUBS',
    'SLACK_BOT_TOKEN',
    'SLACK_CHANNEL_ID',
    'SLACK_CHANNEL_NAME',
    'STRAVA_RUNS_ONLY',
    'STRAVA_POLLING_ENABLED',
    'STRAVA_POLL_INTERVAL_MINUTES',
    'SLACK_TEST_CHANNEL_ID',
    'SCHEDULER_TOKEN',
    'GEMINI_MODEL',
    'ANTHROPIC_MODEL',
  ])
    delete process.env[name];
  const { pool, migrate, rows } = await import('../db/pg');
  if ((await rows('SELECT current_schema() AS name'))[0]?.name !== schema)
    throw Error('Test schema unavailable');
  async function finish() {
    await pool.end();
    await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
    await admin.end();
  }
  return { pool, migrate, rows, finish };
}
