-- StravaSync has verified Strava identities but no Google login subjects.
-- NULL keeps these tracker-only profiles outside Google sign-in.
ALTER TABLE athletes ALTER COLUMN google_sub DROP NOT NULL;
ALTER TABLE connections ADD COLUMN imported_at timestamptz;
