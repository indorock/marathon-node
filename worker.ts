import { runDailyCoach } from './lib/dailyCoach';
import { trackerConfig } from './lib/tracker/config';
import { poll } from './lib/tracker/poller';
import { runWorker } from './lib/strava';
import { pool } from './db/pg';
async function tick() {
  try {
    await runWorker();
    if (!(process.env.NODE_ENV === 'production' && (process.env.SCHEDULER_TOKEN?.length ?? 0) >= 32)) {
      const result = await poll();
      if (result.status === 'failed') console.error('Community sync failed.');
    }
  } catch {
    console.error('Worker failed. Retrying next tick.');
  }
  try {
    await runDailyCoach();
  } catch {
    console.error('Daily coaching failed. Retrying next tick.');
  }
  if (process.argv.includes('--once')) await pool.end();
  else setTimeout(tick, 60000);
}
trackerConfig();
void tick();
