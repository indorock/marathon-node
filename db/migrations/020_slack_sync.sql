-- Shared by the web processes, scheduler and workers. Preserve existing delivery on upgrade.
CREATE TABLE slack_settings (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  enabled boolean NOT NULL DEFAULT true
);
INSERT INTO slack_settings DEFAULT VALUES;
