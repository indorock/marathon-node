-- Stride's community uses the existing Strava connection for the tracker,
-- weekly rankings and configured Slack destination.
DROP FUNCTION shared_activities(boolean);
ALTER TABLE connections DROP COLUMN share_public, DROP COLUMN share_map;

-- Earlier syncs omitted titles, visibility and routes. Re-fetch the full
-- window without guessing visibility or overriding a provider retry.
UPDATE connections SET retry_at=now() WHERE problem IS NULL;

CREATE VIEW shared_activities AS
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
  t.channel IS NOT NULL AS slack
FROM imports s JOIN athletes a ON a.id=s.athlete CROSS JOIN tracker_settings t
WHERE NOT t.runs_only OR s.is_run
UNION ALL
SELECT 'local-'||r.id,r.athlete,a.name,
  coalesce(r.title, CASE WHEN r.kind='run' THEN 'Run' ELSE initcap(r.kind)||' run' END),
  r.day,(r.day+time '12:00') AT TIME ZONE a.zone,
  NULL::timestamptz,r.meters,r.seconds,r.elevation,'Run',true,NULL::text,NULL::uuid,
  a.slack_channel=t.channel
FROM activities r JOIN athletes a ON a.id=r.athlete CROSS JOIN tracker_settings t
WHERE r.shared AND NOT r.excluded
  -- A matching diary entry must not hide a Strava post or its route.
  AND NOT EXISTS (
    SELECT 1 FROM imports s WHERE s.is_run AND s.athlete=r.athlete AND s.day=r.day
      AND abs(r.meters-s.meters)<=r.meters*0.02 AND abs(r.seconds-s.seconds)<=r.seconds*0.05
  );
