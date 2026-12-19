ALTER TABLE athletes ALTER COLUMN weekly_m DROP DEFAULT;
ALTER TABLE goals ADD COLUMN daily_consent text;

-- A pending row leases the athlete's local day to one worker.
CREATE TABLE coach_reviews (
  athlete integer NOT NULL,
  goal integer NOT NULL,
  day date NOT NULL,
  claimed timestamptz NOT NULL DEFAULT now(),
  body text,
  recovery text,
  PRIMARY KEY (athlete, day),
  FOREIGN KEY (athlete,goal) REFERENCES goals(athlete,id) ON DELETE CASCADE
);

CREATE TABLE coach_channels (
  id serial PRIMARY KEY,
  athlete integer NOT NULL REFERENCES athletes ON DELETE CASCADE,
  channel text NOT NULL CHECK (channel IN ('email','slack')),
  destination text NOT NULL,
  workspace text,
  credentials text,
  progress boolean NOT NULL DEFAULT false,
  recovery boolean NOT NULL DEFAULT false,
  UNIQUE (athlete,channel),
  UNIQUE (athlete,id),
  CHECK ((channel='slack') = (credentials IS NOT NULL))
);

CREATE TABLE coach_email_codes (
  athlete integer PRIMARY KEY REFERENCES athletes ON DELETE CASCADE,
  email text NOT NULL,
  digest text NOT NULL,
  issued timestamptz NOT NULL DEFAULT now(),
  attempts integer NOT NULL DEFAULT 0
);

CREATE TABLE coach_deliveries (
  athlete integer NOT NULL,
  day date NOT NULL,
  channel_id integer NOT NULL,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','sending','sent','failed')),
  PRIMARY KEY (athlete,day,channel_id),
  FOREIGN KEY (athlete,day) REFERENCES coach_reviews ON DELETE CASCADE,
  FOREIGN KEY (athlete,channel_id) REFERENCES coach_channels(athlete,id) ON DELETE CASCADE
);
CREATE INDEX queued_coach_deliveries ON coach_deliveries(day) WHERE status='queued';
