ALTER TABLE connections ADD COLUMN comparison boolean NOT NULL DEFAULT false;
ALTER TABLE strava_cache ADD COLUMN cache_id serial UNIQUE;
ALTER TABLE strava_cache ADD COLUMN workout integer;
ALTER TABLE strava_cache ADD COLUMN reviewed boolean NOT NULL DEFAULT false;
ALTER TABLE strava_cache ADD COLUMN excluded boolean NOT NULL DEFAULT false;
ALTER TABLE strava_cache ADD COLUMN kind text NOT NULL DEFAULT 'run';
ALTER TABLE strava_cache ADD FOREIGN KEY (athlete,workout) REFERENCES workouts(athlete,id);
