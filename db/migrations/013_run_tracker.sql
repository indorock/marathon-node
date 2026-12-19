-- Existing private logs stay private when the tracker is installed.
ALTER TABLE activities
  ADD COLUMN shared boolean NOT NULL DEFAULT false,
  ADD COLUMN title text,
  ADD COLUMN elevation integer CHECK (elevation >= 0);
ALTER TABLE athletes ADD COLUMN slack_channel text;
ALTER TABLE connections
  ADD COLUMN share_public boolean NOT NULL DEFAULT false,
  ADD COLUMN share_map boolean NOT NULL DEFAULT false,
  ADD COLUMN last_check timestamptz;
ALTER TABLE strava_cache
  ADD COLUMN title text,
  ADD COLUMN started_at timestamptz,
  ADD COLUMN elapsed integer,
  ADD COLUMN elevation integer,
  ADD COLUMN public_activity boolean NOT NULL DEFAULT false,
  ADD COLUMN route text,
  ADD COLUMN map_key uuid NOT NULL DEFAULT gen_random_uuid() UNIQUE;

CREATE TABLE tracker_settings (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  enabled boolean NOT NULL DEFAULT true,
  minutes integer NOT NULL DEFAULT 10 CHECK(minutes BETWEEN 2 AND 60),
  runs_only boolean NOT NULL DEFAULT true,
  channel text, channel_name text,
  checked_at timestamptz, last_complete timestamptz, problem text, cooldown timestamptz
);
INSERT INTO tracker_settings DEFAULT VALUES;

-- Claim before sending. A crash or uncertain delivery must not cause another post.
CREATE TABLE tracker_deliveries (
  key text PRIMARY KEY, athlete integer REFERENCES athletes ON DELETE CASCADE,
  claimed timestamptz NOT NULL DEFAULT now(), sent boolean NOT NULL DEFAULT false
);

-- A single projection for the feed, summaries, Slack and weekly rankings.
-- Use local noon as a sorting key for date-only diary entries.
CREATE FUNCTION shared_activities(allow_imports boolean) RETURNS TABLE(
  key text, athlete integer, name text, title text, day date, started timestamptz,
  finished timestamptz, meters integer, seconds integer, elevation integer,
  sport text, is_run boolean, external_id text, map_key uuid, slack boolean
) LANGUAGE sql STABLE AS $$
  SELECT 'local-'||r.id,a.id,a.name,
    coalesce(r.title, CASE WHEN r.kind='run' THEN 'Run' ELSE initcap(r.kind)||' run' END),
    r.day,(r.day+time '12:00') AT TIME ZONE a.zone,
    NULL::timestamptz,r.meters,r.seconds,r.elevation,'Run',true,NULL::text,NULL::uuid,
    a.slack_channel=t.channel
  FROM activities r JOIN athletes a ON a.id=r.athlete CROSS JOIN tracker_settings t
  WHERE r.shared AND NOT r.excluded
  UNION ALL
  SELECT 'strava-'||s.external_id,a.id,a.name,coalesce(s.title,s.sport),s.day,s.started_at,
    s.started_at+make_interval(secs=>coalesce(s.elapsed,s.seconds)),s.meters,s.seconds,s.elevation,
    s.sport,s.sport IN ('Run','TrailRun','VirtualRun'),s.external_id,
    CASE WHEN c.share_map AND s.route IS NOT NULL THEN s.map_key END,
    a.slack_channel=t.channel
  FROM strava_cache s JOIN connections c USING(athlete) JOIN athletes a ON a.id=s.athlete
    CROSS JOIN tracker_settings t
  WHERE allow_imports AND c.share_public AND s.public_activity AND s.expires>now()
    AND NOT s.excluded AND s.started_at IS NOT NULL
    AND (NOT t.runs_only OR s.sport IN ('Run','TrailRun','VirtualRun'))
    AND NOT EXISTS (
      SELECT 1 FROM activities r WHERE r.athlete=s.athlete AND r.shared AND NOT r.excluded
        AND r.day=s.day AND abs(r.meters-s.meters)<=r.meters*0.02
        AND abs(r.seconds-s.seconds)<=r.seconds*0.05 AND s.sport IN ('Run','TrailRun','VirtualRun')
    )
$$;
