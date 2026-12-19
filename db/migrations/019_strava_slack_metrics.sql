-- Format before rounding, as in Strava Sync. The training log keeps its whole metres.
ALTER TABLE strava_cache
  ADD COLUMN distance_meters double precision,
  ADD COLUMN elevation_gain_meters double precision;
