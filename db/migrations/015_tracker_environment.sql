-- Only runtime events need to be shared between the web and worker processes.
CREATE TABLE tracker_sync_log (
  id bigserial PRIMARY KEY,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  kind text NOT NULL CHECK (kind IN ('automatic','manual','quota')),
  complete boolean NOT NULL DEFAULT false,
  problem text,
  cooldown timestamptz
);
CREATE INDEX tracker_log_time ON tracker_sync_log (recorded_at);
CREATE INDEX tracker_log_cooldown ON tracker_sync_log (cooldown) WHERE cooldown IS NOT NULL;

-- Preserve the last successful window even if later checks only partially succeeded.
INSERT INTO tracker_sync_log (kind, recorded_at, complete)
SELECT 'automatic',last_complete,true FROM tracker_settings WHERE last_complete IS NOT NULL;
INSERT INTO tracker_sync_log (kind, recorded_at)
SELECT 'automatic',checked_at FROM tracker_settings
WHERE checked_at IS NOT NULL AND checked_at IS DISTINCT FROM last_complete;
INSERT INTO tracker_sync_log (kind,problem)
SELECT 'manual',problem FROM tracker_settings WHERE problem IS NOT NULL;
INSERT INTO tracker_sync_log (kind,cooldown)
SELECT 'quota',cooldown FROM tracker_settings WHERE cooldown>now();

DROP VIEW shared_activities;
DROP TABLE tracker_settings;

-- The caller supplies the same environment settings for every tracker query.
CREATE FUNCTION shared_activities(runs_only boolean, destination text) RETURNS TABLE(
  key text, athlete integer, name text, title text, day date, started timestamptz,
  finished timestamptz, meters integer, seconds integer, elevation integer,
  sport text, is_run boolean, external_id text, map_key uuid, slack boolean
) LANGUAGE sql STABLE AS $$
WITH imports AS (
  SELECT s.*,s.sport IN ('Run','TrailRun','VirtualRun') AS is_run
  FROM strava_cache s
  WHERE s.public_activity AND s.expires>now() AND NOT s.excluded AND s.started_at IS NOT NULL
)
SELECT 'strava-'||s.external_id AS key,s.athlete,a.name,coalesce(s.title,s.sport) AS title,
  s.day,s.started_at AS started,
  s.started_at+make_interval(secs=>coalesce(s.elapsed,s.seconds)) AS finished,
  s.meters,s.seconds,s.elevation,s.sport,s.is_run,s.external_id,
  CASE WHEN s.route IS NOT NULL THEN s.map_key END AS map_key,
  destination IS NOT NULL AS slack
FROM imports s JOIN athletes a ON a.id=s.athlete
WHERE NOT runs_only OR s.is_run
UNION ALL
SELECT 'local-'||r.id,r.athlete,a.name,
  coalesce(r.title, CASE WHEN r.kind='run' THEN 'Run' ELSE initcap(r.kind)||' run' END),
  r.day,(r.day+time '12:00') AT TIME ZONE a.zone,
  NULL::timestamptz,r.meters,r.seconds,r.elevation,'Run',true,NULL::text,NULL::uuid,
  a.slack_channel=destination
FROM activities r JOIN athletes a ON a.id=r.athlete
WHERE r.shared AND NOT r.excluded
  -- A matching diary entry must not hide a Strava post or its route.
  AND NOT EXISTS (
    SELECT 1 FROM imports s WHERE s.is_run AND s.athlete=r.athlete AND s.day=r.day
      AND abs(r.meters-s.meters)<=r.meters*0.02 AND abs(r.seconds-s.seconds)<=r.seconds*0.05
  );
$$;
