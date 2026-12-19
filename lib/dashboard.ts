import { add, diff, type Goal, type Session } from './plan';

// Link both editions selected through search and manually entered Berlin races.
// Keep the wordmark off half marathons, relays and unrelated Berlin events.
export function isBerlinMarathon(goal: Pick<Goal, 'name' | 'distance' | 'source_url'>) {
  if (Math.abs(goal.distance - 42195) > 5) return false;
  const name = goal.name
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  return (
    goal.source_url === 'https://getcoachsteve.com/races/berlin-marathon' ||
    (/\bberlin ?marathon\b/.test(name) && !/\b(half|relay|inline|virtual|halbmarathon)\b/.test(name))
  );
}

export function remaining(days: number) {
  if (days < 0) return ['Race date passed'];
  if (days === 0) return ['Race day'];
  const weeks = Math.floor(days / 7);
  const rest = days % 7;
  return [
    weeks && weeks + ' week' + (weeks === 1 ? '' : 's'),
    rest && rest + ' day' + (rest === 1 ? '' : 's'),
  ].filter(Boolean) as string[];
}

const formats = {
  full: { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' },
  short: { day: 'numeric', month: 'short' },
  day: { weekday: 'short' },
  guide: { weekday: 'long', day: 'numeric', month: 'short' },
} satisfies Record<string, Intl.DateTimeFormatOptions>;
const formatters = new Map<string, Intl.DateTimeFormat>();
export function displayDate(date: string, format: keyof typeof formats = 'short') {
  if (!formatters.has(format))
    formatters.set(format, new Intl.DateTimeFormat('en-GB', { ...formats[format], timeZone: 'UTC' }));
  return formatters.get(format)!.format(new Date(date));
}

export function workoutIcon(kind: string) {
  if (/^rest$/i.test(kind)) return 'rest';
  if (/race/i.test(kind)) return 'flag';
  if (/tempo|interval|repeat|threshold|hills|speed|fartlek/i.test(kind)) return 'tempo';
  if (/long|medium/i.test(kind)) return 'long';
  return 'shoe';
}

// A training week ends on the race weekday, including non-Sunday events.
// The progress report still compares Monday–Sunday calendar weeks.
export function trainingWeeks<T extends Session>(
  race: string,
  now: string,
  workouts: T[],
  length: number,
  requested: unknown,
) {
  const starts = new Set(workouts.map((w) => add(race, -6 - 7 * Math.floor(diff(race, w.day) / 7))));
  starts.add(add(race, -6));
  const weeks = [...starts].sort().map((start) => {
    const end = add(start, 6);
    const entries = workouts.filter((w) => w.day >= start && w.day <= end);
    const number = length - diff(race, end) / 7;
    return {
      start,
      end,
      entries,
      number: number > 0 ? number : null,
      meters: entries.reduce((n, w) => n + (w.meters ?? 0), 0),
      partial: entries.some((w) => w.meters == null),
      days: Array.from({ length: 7 }, (_, i) => add(start, i)),
    };
  });
  const upcoming = weeks.findIndex((w) => w.end >= now);
  const current = upcoming === -1 ? weeks.length - 1 : upcoming;
  const override = weeks.findIndex((w) => w.start === requested);
  const index = override === -1 ? current : override;
  return { weeks, index, current, week: weeks[index], length };
}
