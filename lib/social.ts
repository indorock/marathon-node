import { rows, type DB } from '../db/pg';
import type { Goal } from './plan';
export const milestones = [
  'Completed a training week',
  'Finished a long run',
  'Reached a new distance milestone',
  'Started tapering',
  'Completed my goal race',
  'Back to consistent training',
] as const;
const normal = (s: string) =>
  s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
const tokens = (s: string) =>
  new Set(
    normal(s)
      .split(' ')
      .filter((x) => x && !/^(the|20\d\d)$/.test(x)),
  );
type Race = Pick<Goal, 'name' | 'city' | 'day' | 'distance' | 'provider_id'>;
export function similar(a: Race, b: Race) {
  if (a.day !== b.day || Math.abs(a.distance - b.distance) > 5) return false;
  if (a.city && b.city && normal(a.city) !== normal(b.city)) return false;
  if (a.provider_id && b.provider_id) return a.provider_id === b.provider_id;
  const left = tokens(a.name),
    right = tokens(b.name);
  const common = [...left].filter((t) => right.has(t));
  return (
    common.some((t) => !['marathon', 'race', 'run', 'half', 'city'].includes(t)) &&
    (2 * common.length) / (left.size + right.size) >= 0.75
  );
}
export type Runner = Race & {
  id: number;
  display: string;
  state?: string;
  incoming?: string;
  source_url?: string;
};
export async function runners(g: Goal, db?: DB) {
  if (!g.discover) return [];
  const others = await rows<Runner>(
    `SELECT g.id,a.name AS display,r.name,r.city,r.day,r.distance,r.provider_id,r.source_url,s.state,t.state AS incoming
 FROM goals g JOIN athletes a ON a.id=g.athlete JOIN races r ON g.race=r.id
 LEFT JOIN connections_social s ON s.author=g.id AND s.viewer=$1
 LEFT JOIN connections_social t ON t.author=$1 AND t.viewer=g.id
 WHERE g.id<>$1 AND g.active AND g.discover AND r.day=$2 AND r.distance BETWEEN $3::int-5 AND $3::int+5 ORDER BY a.name`,
    [g.id, g.day, g.distance],
    db,
  );
  return others.filter((x) => similar(g, x));
}
export async function feed(g: Goal, before: number) {
  const people = await runners(g);
  const authors = people.filter((p) => p.state === 'following').map((p) => p.id);
  const posts = await rows(
    `SELECT p.id,p.created,p.milestone,a.name FROM posts p
 JOIN goals g ON g.id=p.goal JOIN athletes a ON a.id=g.athlete
 JOIN connections_social s ON s.author=p.goal JOIN goals v ON v.id=s.viewer
 WHERE NOT p.archived AND s.viewer=$1 AND s.state='following' AND p.goal=ANY($2::int[]) AND g.active AND g.discover AND g.sharing AND v.active AND v.discover AND p.id<$3
 ORDER BY p.id DESC LIMIT 11`,
    [g.id, authors, before],
  );
  return { posts: posts.slice(0, 10), more: posts.length > 10 };
}
