import { runWorker } from './lib/strava';
import { pool } from './db/pg';
async function tick() {
  try {
    await runWorker();
  } catch {
    console.error('Worker failed. Retrying next tick.');
  }
  if (process.argv.includes('--once')) await pool.end();
  else setTimeout(tick, 60000);
}
void tick();
