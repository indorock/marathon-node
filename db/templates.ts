import { transaction, type DB } from './pg';
import type { WeekRecord, ActivityTypeRecord, EventRecord } from './adapters/interface';

export interface Template {
  name: string;
  full_name: string;
  source_url?: string;
  weekstarts: string;
  enabled: boolean;
  distance: number;
  weeks: WeekRecord[];
  info: ActivityTypeRecord[];
}
export type StoredPlan = Template & { revision: number };
async function save(db: DB, t: Template, mode: 'seed' | 'import') {
  // Seeding adds missing defaults without replacing locally edited schedules.
  const conflict =
    mode === 'seed'
      ? 'DO NOTHING'
      : `DO UPDATE SET
    (full_name,source_url,weekstarts,enabled,distance,weeks,info)=
    (excluded.full_name,excluded.source_url,excluded.weekstarts,excluded.enabled,excluded.distance,excluded.weeks,excluded.info),
    revision=templates.revision+1 WHERE NOT templates.admin_edited`;
  await db.query(
    `INSERT INTO templates(name,full_name,source_url,weekstarts,enabled,distance,weeks,info)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(name) ${conflict}`,
    [
      t.name,
      t.full_name || t.name,
      t.source_url,
      t.weekstarts,
      t.enabled,
      t.distance,
      JSON.stringify(t.weeks),
      JSON.stringify(t.info),
    ],
  );
}
export async function seed() {
  await transaction(async (db) => {
    for (const [distance, label, base, long] of [
      [42195, 'Marathon', 8, [12, 14, 16, 12, 18, 20, 22, 16, 24, 26, 20, 28, 30, 22, 14, 0]],
      [21098, 'Half marathon', 4, [8, 10, 12, 9, 13, 15, 17, 12, 8, 0]],
      [10000, '10K', 4, [5, 6, 7, 5, 8, 9, 6, 0]],
      [5000, '5K', 1, [3, 4, 5, 4, 5, 6, 4, 0]],
    ] as const) {
      const weeks = long.map((km, i) => ({
        week_number: i + 1,
        days: [0, 1, 2, 3, 4, 5, 6].map((j) => {
          const run = j === 1 || j === 3 || j === 6 || (j === 5 && distance === 42195 && km);
          const kind = !run
            ? 'rest'
            : j === 6
              ? km
                ? 'long'
                : 'race'
              : j === 3 && km && i % 2
                ? 'tempo'
                : 'easy';
          const n = j === 6 ? km : j === 5 || !km ? 3 : base;
          return {
            day_number: j + 1,
            activity_type: kind,
            description: kind === 'rest' ? 'Rest' : kind === 'race' ? 'Race day' : n + ' km ' + kind + ' run',
          };
        }),
      }));
      await save(
        db,
        {
          name: 'steady-' + distance,
          full_name: label + ' · ' + long.length + ' weeks',
          distance,
          enabled: true,
          weekstarts: 'mon',
          weeks,
          info: [
            { type: 'easy', description: 'Comfortable, conversational running.' },
            {
              type: 'tempo',
              description: 'Controlled sustained effort, with easy running to warm up and cool down.',
            },
            { type: 'long', description: 'Steady endurance run at a conversational effort.' },
          ],
        },
        'seed',
      );
    }
  });
}
export async function importLegacy() {
  const mongo = process.env.DB_ADAPTER === 'mongodb';
  const { getAdapter } = await import('./database');
  const source = await getAdapter();
  let programs: { name: string; enabled?: boolean | number }[] = [],
    events: EventRecord[] = [];
  try {
    if (mongo) {
      const { MongoClient } = await import('mongodb');
      const client = new MongoClient(process.env.MONGODB_URI || 'mongodb://localhost:27017');
      try {
        const db = client.db(process.env.MONGODB_DB || 'marathon');
        programs = await db
          .collection<{ name: string; enabled?: boolean }>('training_programs')
          .find()
          .toArray();
        events = await db
          .collection<EventRecord>('events')
          .find({}, { projection: { _id: 0 } })
          .toArray();
      } finally {
        await client.close();
      }
    } else {
      const { DatabaseSync } = await import('node:sqlite');
      const legacy = new DatabaseSync(process.env.DB_PATH || 'db/marathon.db', { readOnly: true });
      try {
        programs = legacy.prepare('SELECT * FROM training_programs').all() as typeof programs;
        events = legacy.prepare('SELECT * FROM events').all() as unknown as EventRecord[];
      } finally {
        legacy.close();
      }
    }
    await transaction(async (db) => {
      for (const p of programs) {
        const meta = await source.getProgram(p.name);
        if (!meta) throw Error('Missing template');
        const km = p.name.match(/(\d+(?:\.\d+)?)k/i);
        const distance = /half[ _-]?marathon/i.test(p.name)
          ? 21098
          : km
            ? Math.round(Number(km[1]) * 1000)
            : 42195;
        const alwaysEnabled = [5000, 10000, 21098].some((m) => Math.abs(m - distance) <= 5);
        await save(
          db,
          {
            ...meta,
            distance,
            enabled: alwaysEnabled || Boolean(p.enabled ?? true),
            weeks: await source.getSchedule(p.name),
            info: await source.getActivityTypes(p.name),
          },
          'import',
        );
      }
      for (const e of events)
        await db.query(
          `INSERT INTO races(name,day,distance,legacy,legacy_key) VALUES($1,$2,$3,$4,$5) ON CONFLICT(legacy_key) DO NOTHING`,
          [
            e.race_name,
            e.race_datetime.slice(0, 10),
            Number(process.env.LEGACY_DISTANCE_M || 42195),
            e,
            e.race_name + '@' + e.race_datetime,
          ],
        );
    });
  } finally {
    await source.close?.();
  }
}
