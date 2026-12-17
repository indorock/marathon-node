import { migrate, pool } from './pg';
import { seed, importLegacy } from './templates';
try {
  await migrate();
  if (process.argv[2] === 'seed') await seed();
  if (process.argv[2] === 'import') await importLegacy();
} finally {
  await pool.end();
}
