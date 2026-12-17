CREATE TABLE session (sid varchar PRIMARY KEY, sess json NOT NULL, expire timestamp NOT NULL);
CREATE INDEX session_expiry ON session(expire);
CREATE TABLE athletes (
 id serial PRIMARY KEY, google_sub text UNIQUE NOT NULL, name text NOT NULL,
 zone text NOT NULL DEFAULT 'UTC', units text NOT NULL DEFAULT 'km' CHECK(units IN ('km','mi')),
 weekly_m integer DEFAULT 0 CHECK(weekly_m>=0), available int[] DEFAULT '{0,1,2,3,4,5,6}'
);
CREATE TABLE templates (
 name text PRIMARY KEY, full_name text NOT NULL, source_url text, weekstarts text,
 enabled boolean NOT NULL, distance integer NOT NULL CHECK(distance>0), weeks jsonb NOT NULL, info jsonb NOT NULL
);
CREATE TABLE races (
 id serial PRIMARY KEY, name text NOT NULL, day date NOT NULL, city text NOT NULL DEFAULT '',
 distance integer NOT NULL CHECK(distance>0), provider_id text, legacy jsonb, legacy_key text UNIQUE
);
CREATE INDEX race_day ON races(day,distance);
CREATE UNIQUE INDEX race_external ON races(provider_id,day,distance) WHERE provider_id IS NOT NULL;
CREATE TABLE goals (
 id serial PRIMARY KEY, athlete integer NOT NULL REFERENCES athletes ON DELETE CASCADE,
 race integer NOT NULL REFERENCES races, target integer NOT NULL CHECK(target>0),
 template text REFERENCES templates, active boolean NOT NULL DEFAULT true, version integer NOT NULL DEFAULT 1,
 UNIQUE(athlete,id)
);
CREATE UNIQUE INDEX active_goal ON goals(athlete) WHERE active;
CREATE TABLE workouts (
 id serial PRIMARY KEY, athlete integer NOT NULL, goal integer NOT NULL, day date NOT NULL, kind text NOT NULL,
 description text NOT NULL, meters integer CHECK(meters>=0), seconds integer CHECK(seconds>=0),
 status text NOT NULL DEFAULT 'planned' CHECK(status IN ('planned','done','skipped','archived')),
 baseline jsonb NOT NULL, UNIQUE(athlete,id), FOREIGN KEY(athlete,goal) REFERENCES goals(athlete,id) ON DELETE CASCADE
);
CREATE INDEX workout_day ON workouts(athlete,goal,day);
CREATE TABLE revisions (
 id serial PRIMARY KEY, athlete integer NOT NULL, workout integer NOT NULL, previous jsonb NOT NULL,
 replacement jsonb NOT NULL, reason text NOT NULL, created timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY (athlete,workout) REFERENCES workouts(athlete,id) ON DELETE CASCADE
);
