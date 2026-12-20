import { migrate, pool } from './pg';
import { seed } from './templates';

const command = process.argv[2];
if (command !== 'migrate' && command !== 'seed') throw Error('Expected migrate or seed');
try {
  await migrate();
  if (command === 'seed') await seed();
} finally {
  await pool.end();
}
