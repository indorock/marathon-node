-- A recovery boundary survives changes to the admin's optional day filter.
-- Retain only delivery hashes so an edited or reimported run stays excluded.
ALTER TABLE slack_settings ADD COLUMN sync_start timestamptz;
CREATE TABLE slack_exclusions (key_hash text PRIMARY KEY);

CREATE FUNCTION slack_run_allowed(run_key text, run_start timestamptz, runner integer, run_day date)
RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT NOT EXISTS (
    SELECT FROM slack_exclusions WHERE key_hash=encode(sha256(convert_to(run_key,'UTF8')),'hex')
  ) AND EXISTS (
    SELECT FROM slack_settings WHERE singleton AND (sync_start IS NULL OR
      CASE WHEN run_key LIKE 'local-%' THEN
        -- Diary entries have no recorded start time. Require a later local day.
        run_day > (sync_start AT TIME ZONE (SELECT zone FROM athletes WHERE id=runner))::date
      ELSE run_start > sync_start END)
  )
$$;
