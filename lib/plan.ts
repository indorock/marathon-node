import { z } from 'zod';
import type { Template } from '../db/templates';
import { rows, type DB } from '../db/pg';
import { Problem } from './auth';
export const id = z.coerce.number().int().positive().max(2147483647);
export const date = z.iso.date();
export function today(zone: string, now = new Date()) {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: zone }).format(now);
}
export const add = (day: string, n: number) =>
  new Date(Date.parse(day) + n * 86400000).toISOString().slice(0, 10);
export const dow = (day: string) => new Date(day).getUTCDay();
export const monday = (day: string) => add(day, -((dow(day) + 6) % 7));
export const diff = (a: string, b: string) => (Date.parse(a) - Date.parse(b)) / 86400000;
export const unit = (units: string) => (units === 'mi' ? 1609.344 : 1000);
export const distance = (m: number | null, units = 'km') =>
  m == null ? 'Unknown' : Number((m / unit(units)).toFixed(2)) + ' ' + units;
export const duration = (n: number) =>
  [Math.floor(n / 3600), Math.floor(n / 60) % 60, n % 60].map((x) => String(x).padStart(2, '0')).join(':');
export const time = z
  .string()
  .regex(/^\d{1,2}:[0-5]\d:[0-5]\d$/)
  .transform((v) => v.split(':').reduce((n, x) => n * 60 + Number(x), 0))
  .pipe(z.number().positive());
export type Session = {
  day: string;
  kind: string;
  description: string;
  meters: number | null;
  seconds: number | null;
};
export type Workout = Session & { id: number; goal: number; status: string; baseline: Session };
export type Goal = {
  id: number;
  name: string;
  day: string;
  city: string;
  distance: number;
  target: number;
  template: string | null;
  version: number;
  discover: boolean;
  sharing: boolean;
  started: string;
  active: boolean;
  daily_consent?: string | null;
  source_url?: string;
  provider_id?: string;
};
export type Athlete = {
  id: number;
  name: string;
  zone: string;
  units: string;
  weekly_m: number | null;
  available: number[];
};
export const goalQuery =
  'SELECT g.*,r.name,r.day,r.city,r.distance,r.source_url,r.provider_id FROM goals g JOIN races r ON g.race=r.id WHERE athlete=$1';
export async function active(uid: number, db?: DB) {
  return (await rows<Goal>(goalQuery + ' AND active', [uid], db))[0];
}
export async function schedule(uid: number, gid: number, db?: DB) {
  return rows<Workout>(
    "SELECT * FROM workouts WHERE athlete=$1 AND goal=$2 AND status!='archived' ORDER BY day,id",
    [uid, gid],
    db,
  );
}
export function measures(text: string) {
  const first = text.trim().match(/^(\d+(?:[.,]\d+)?)\s*(km?|mi(?:les?)?|min(?:utes?)?)\b/i);
  const n = first ? Number(first[1].replace(',', '.')) : 0;
  const u = first?.[2].toLowerCase() || '';
  const ambiguous = /^\d+(?:\.\d+)?\s*(?:km?|mi|min)\s*(?:[-–]|to\b|or\b|\+\s*\d+\s*k)/i.test(text);
  if (ambiguous) return { meters: null, seconds: null };
  return {
    meters: n && !u.startsWith('min') ? Math.round(n * unit(u.startsWith('mi') ? 'mi' : 'km')) : null,
    seconds: u.startsWith('min') ? Math.round(n * 60) : null,
  };
}
export function buildPlan(template: Template | undefined, day: string, meters: number, start: string) {
  const all = template?.weeks.flatMap((w) => w.days) ?? [];
  const race = { day, kind: 'race', description: 'Race day', meters, seconds: null };
  if (!all.length) return [race];
  return [
    ...all
      .slice(0, -1)
      .map((w, i) => ({
        day: add(day, i + 1 - all.length),
        kind: w.activity_type,
        description: w.description,
        ...(w.activity_type === 'rest' ? { meters: 0, seconds: 0 } : measures(w.description)),
      }))
      .filter((w) => w.day >= start),
    { ...race, description: all.at(-1)!.description || 'Race day' },
  ];
}
export async function insertPlan(db: DB, uid: number, gid: number, plan: Session[]) {
  await db.query(
    `INSERT INTO workouts(athlete,goal,day,kind,description,meters,seconds,baseline)
 SELECT $1,$2,(w->>'day')::date,w->>'kind',w->>'description',(w->>'meters')::int,(w->>'seconds')::int,w
 FROM jsonb_array_elements($3) w WHERE NOT EXISTS(SELECT 1 FROM workouts WHERE athlete=$1 AND goal=$2 AND status='done' AND day=(w->>'day')::date)`,
    [uid, gid, JSON.stringify(plan)],
  );
}
export const change = z.object({
  day: date,
  kind: z.string().trim().min(1).max(64),
  description: z.string().trim().min(1).max(5000),
  meters: z.preprocess((v) => (v === '' ? null : v), z.coerce.number().int().min(0).max(1000000).nullable()),
  seconds: z.preprocess((v) => (v === '' ? null : v), z.coerce.number().int().min(0).max(864000).nullable()),
});
export async function revise(
  db: DB,
  uid: number,
  wid: number,
  replacement: Session,
  status: string,
  reason: string,
) {
  const [old] = await rows<Workout>(
    `SELECT w.* FROM workouts w JOIN goals g ON w.goal=g.id WHERE w.athlete=$1 AND w.id=$2 AND g.active AND w.status!='archived' FOR UPDATE OF w`,
    [uid, wid],
    db,
  );
  if (!old) throw new Problem('Session unavailable', 404);
  const { day, kind, description, meters, seconds } = replacement;
  if (old.day !== day && kind !== 'rest') {
    // Keep a single rest day when a session moves into its slot.
    const [rest] = await rows<Workout>(
      "SELECT * FROM workouts WHERE goal=$1 AND athlete=$2 AND day=$3 AND kind='rest' AND status='planned' ORDER BY id LIMIT 1 FOR UPDATE",
      [old.goal, uid, day],
      db,
    );
    if (rest)
      await revise(
        db,
        uid,
        rest.id,
        { day: old.day, kind: 'rest', description: rest.description, meters: 0, seconds: 0 },
        'planned',
        'Rest day swapped with moved session',
      );
  }
  await db.query(
    'UPDATE workouts SET day=$3,kind=$4,description=$5,meters=$6,seconds=$7,status=$8 WHERE athlete=$1 AND id=$2',
    [uid, wid, day, kind, description, meters, seconds, status],
  );
  await db.query(
    'INSERT INTO revisions(athlete,workout,previous,replacement,reason) VALUES($1,$2,$3,$4,$5)',
    [uid, wid, old, { ...replacement, status }, reason],
  );
  await db.query('UPDATE goals SET version=version+1 WHERE id=$1 AND athlete=$2', [old.goal, uid]);
}
