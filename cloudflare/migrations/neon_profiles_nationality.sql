-- Add the country-name nationality field used by MotherWrite profiles.
BEGIN;

ALTER TABLE mecopay_heart.profiles
  ADD COLUMN IF NOT EXISTS nationality text;

COMMIT;
