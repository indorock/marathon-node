CREATE TABLE connections (
 athlete integer PRIMARY KEY REFERENCES athletes ON DELETE CASCADE,
 account text NOT NULL UNIQUE, credentials text NOT NULL, synced timestamptz, problem text,
 retry_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE strava_cache (
 athlete integer NOT NULL REFERENCES connections ON DELETE CASCADE, external_id text NOT NULL,
 day date NOT NULL, meters integer NOT NULL, seconds integer NOT NULL, sport text NOT NULL, device text,
 expires timestamptz NOT NULL DEFAULT now()+interval '36 hours', PRIMARY KEY(athlete,external_id)
);
CREATE TABLE activities (
 id serial PRIMARY KEY, athlete integer NOT NULL REFERENCES athletes ON DELETE CASCADE,
 day date NOT NULL, meters integer NOT NULL CHECK(meters>0), seconds integer NOT NULL CHECK(seconds>0),
 kind text NOT NULL, effort integer CHECK(effort BETWEEN 1 AND 10), source_id text,
 workout integer, reviewed boolean NOT NULL DEFAULT false, excluded boolean NOT NULL DEFAULT false,
 FOREIGN KEY(athlete,workout) REFERENCES workouts(athlete,id), UNIQUE(athlete,source_id)
);
CREATE INDEX recent_activity ON activities(athlete,day);
