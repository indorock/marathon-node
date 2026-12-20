-- This imported edition inherited the default marathon distance.
UPDATE races
SET distance = 6000
WHERE legacy_key = 'B2 Run@2026-09-16 19:00:00'
  AND name = 'B2 Run'
  AND day = DATE '2026-09-16'
  AND distance = 42195;
