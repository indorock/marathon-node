-- Keep cached runs and map URLs when a verified Strava account moves
-- from a tracker-only profile to its owner's signed-in Stride profile.
ALTER TABLE strava_cache DROP CONSTRAINT strava_cache_athlete_fkey,
  ADD CONSTRAINT strava_cache_athlete_fkey FOREIGN KEY (athlete)
  REFERENCES connections(athlete) ON UPDATE CASCADE ON DELETE CASCADE;
