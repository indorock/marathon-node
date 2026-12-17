CREATE TABLE checkins (
 id serial PRIMARY KEY, athlete integer NOT NULL REFERENCES athletes ON DELETE CASCADE,
 day date NOT NULL, report jsonb NOT NULL
);
CREATE INDEX recent_checkins ON checkins(athlete,id DESC);
CREATE TABLE messages (
 id serial PRIMARY KEY, athlete integer NOT NULL, goal integer NOT NULL,
 question text NOT NULL, answer text NOT NULL, created timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(athlete,goal) REFERENCES goals(athlete,id) ON DELETE CASCADE
);
CREATE INDEX private_chat ON messages(athlete,goal,id);
CREATE TABLE proposals (
 id serial PRIMARY KEY, athlete integer NOT NULL, goal integer NOT NULL, workout integer NOT NULL,
 fingerprint text NOT NULL, replacement jsonb NOT NULL, reason text NOT NULL,
 state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','accepted','declined','superseded')),
 FOREIGN KEY(athlete,goal) REFERENCES goals(athlete,id) ON DELETE CASCADE,
 FOREIGN KEY(athlete,workout) REFERENCES workouts(athlete,id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX one_proposal ON proposals(athlete,goal) WHERE state='pending';
