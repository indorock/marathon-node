import 'dotenv/config';
import pg from 'pg';
import { readdir, readFile } from 'node:fs/promises';

pg.types.setTypeParser(1082, (value) => value);
if (!process.env.DATABASE_URL) throw Error('DATABASE_URL is required');
export const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
pool.on('error', () => console.error('Database connection lost'));
export type DB = pg.Pool | pg.PoolClient;
export async function rows<T = pg.QueryResultRow>(
  sql: string,
  args: unknown[] = [],
  db: DB = pool,
): Promise<T[]> {
  return (await db.query(sql, args)).rows;
}
export async function transaction<T>(fn: (client: pg.PoolClient) => Promise<T>) {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    const value = await fn(db);
    await db.query('COMMIT');
    return value;
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  } finally {
    db.release();
  }
}
export async function migrate() {
  await transaction(async (db) => {
    await db.query('SELECT pg_advisory_xact_lock(934202)');
    await db.query('CREATE TABLE IF NOT EXISTS migrations(name text PRIMARY KEY)');
    for (const file of (await readdir('db/migrations')).filter((f) => f.endsWith('.sql')).sort()) {
      if ((await rows('SELECT name FROM migrations WHERE name=$1', [file], db)).length) continue;
      await db.query(await readFile('db/migrations/' + file, 'utf8'));
      await db.query('INSERT INTO migrations VALUES ($1)', [file]);
    }
  });
}
