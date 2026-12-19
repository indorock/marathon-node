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
export type Runner = {
  id: number | null;
  athlete: number;
  display: string;
  state?: string;
  incoming?: string;
  name?: string;
  city?: string;
  day?: string;
  distance?: number;
  source_url?: string;
};
export async function runners(g?: Goal, db?: DB) {
  return rows<Runner>(
    `SELECT g.id,a.id AS athlete,a.name AS display,r.name,r.city,r.day,r.distance,r.source_url,s.state,t.state AS incoming
     FROM athletes a LEFT JOIN goals g ON g.athlete=a.id AND g.active AND g.discover
     LEFT JOIN races r ON g.race=r.id
     LEFT JOIN connections_social s ON s.author=g.id AND s.viewer=$1
     LEFT JOIN connections_social t ON t.author=$1 AND t.viewer=g.id
     ORDER BY lower(a.name),a.id`,
    [g?.id ?? null],
    db,
  );
}
export async function feed(g: Goal, before: number) {
  const posts = await rows(
    `SELECT p.id,p.created,p.milestone,a.name FROM posts p
 JOIN goals g ON g.id=p.goal JOIN athletes a ON a.id=g.athlete
 JOIN connections_social s ON s.author=p.goal JOIN goals v ON v.id=s.viewer
 WHERE NOT p.archived AND s.viewer=$1 AND s.state='following' AND g.active AND g.discover AND g.sharing AND v.active AND v.discover AND p.id<$2
 ORDER BY p.id DESC LIMIT 11`,
    [g.id, before],
  );
  return { posts: posts.slice(0, 10), more: posts.length > 10 };
}
