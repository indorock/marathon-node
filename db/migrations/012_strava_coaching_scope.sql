-- Keep AI conversation context separate across opt-outs and reconnections.
-- These random keys stay within the application, never in the provider payload.
ALTER TABLE connections ADD COLUMN coaching_scope uuid NOT NULL DEFAULT gen_random_uuid();
ALTER TABLE messages ADD COLUMN strava_scope uuid;
