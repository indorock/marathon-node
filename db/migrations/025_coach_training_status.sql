-- Preserve the label that accompanied a review, even if the runner logs more runs later.
ALTER TABLE coach_reviews ADD COLUMN training_status text;
