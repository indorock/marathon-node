ALTER TABLE templates
  ADD COLUMN revision integer NOT NULL DEFAULT 1,
  ADD COLUMN admin_edited boolean NOT NULL DEFAULT false;
