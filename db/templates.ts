import { transaction, type DB } from './pg';

interface WeekRecord {
  week_number: number;
  days: { day_number: number; activity_type: string; description: string }[];
}

export interface Template {
  name: string;
  full_name: string;
  source_url?: string;
  weekstarts: string;
  enabled: boolean;
  distance: number;
  weeks: WeekRecord[];
  info: { type: string; description: string }[];
}
export type StoredPlan = Template & { revision: number };
async function seedTemplate(db: DB, t: Template) {
  // Seeding adds missing defaults without replacing locally edited schedules.
  await db.query(
    `INSERT INTO templates(name,full_name,source_url,weekstarts,enabled,distance,weeks,info)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(name) DO NOTHING`,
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
      await seedTemplate(db, {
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
      });
    }
  });
}
