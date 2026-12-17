import { createHmac } from 'node:crypto';
import { z } from 'zod';
const race = z.object({
  series: z.object({
    name: z.string(),
    url: z.string().startsWith('https://getcoachsteve.com/races/'),
    location: z.object({ city: z.string().nullish(), country_code: z.string().nullish() }),
  }),
  edition: z.object({
    start_date: z.iso.date(),
    status: z.string(),
    date_status: z.string(),
    events: z.array(
      z.object({
        id: z.string(),
        distance_meters: z.number().positive().nullish(),
        race_date: z.iso.date().nullish(),
      }),
    ),
  }),
});
export type Edition = {
  name: string;
  day: string;
  city: string;
  distance: number;
  provider_id: string;
  source_url: string;
};
export function signature(r: Edition) {
  return createHmac('sha256', process.env.SESSION_SECRET!)
    .update(JSON.stringify([r.name, r.day, r.city, r.distance, r.provider_id, r.source_url]))
    .digest('hex');
}
let requests: number[] = [];
export async function search(query: string) {
  requests = requests.filter((t) => t > Date.now() - 60000);
  if (requests.length >= 115) throw Error('Limit');
  requests.push(Date.now());
  const res = await fetch(
    'https://getcoachsteve.com/api/races/v1/search?' +
      new URLSearchParams({ query, discipline: 'running', limit: '8' }),
    { signal: AbortSignal.timeout(6000) },
  );
  if (!res.ok) throw Error('Race search failed');
  const data = z.object({ results: z.array(z.unknown()) }).parse(await res.json());
  return data.results.flatMap((value) => {
    const parsed = race.safeParse(value);
    if (!parsed.success) return [];
    const { series, edition } = parsed.data;
    if (['cancelled', 'postponed', 'completed', 'conflict'].includes(edition.status)) return [];
    return edition.events
      .filter((e) => e.distance_meters)
      .map((e) => {
        const result = {
          name: series.name,
          day: e.race_date || edition.start_date,
          city: series.location.city || '',
          country: series.location.country_code,
          source_url: series.url,
          provider_id: e.id,
          distance: Math.round(e.distance_meters!),
          tentative: edition.date_status !== 'confirmed',
        };
        return { ...result, signature: signature(result) };
      });
  });
}
