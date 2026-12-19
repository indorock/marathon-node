-- A null cutoff preserves the existing sync window. Compare dates in the runner's log.
ALTER TABLE slack_settings ADD COLUMN post_after date;
