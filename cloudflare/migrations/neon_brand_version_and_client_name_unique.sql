-- Brand create/update version tracking and per-client name uniqueness.
-- The duplicate check runs first; this migration makes no schema change if duplicates exist.
BEGIN;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM mecopay_heart.brands
    GROUP BY user_id, lower(trim(name))
    HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'Cannot add Brand uniqueness: duplicate names exist for a client';
  END IF;
END $$;

ALTER TABLE mecopay_heart.brands
  ADD COLUMN IF NOT EXISTS version integer NOT NULL DEFAULT 1;

CREATE UNIQUE INDEX IF NOT EXISTS brands_user_id_name_unique
  ON mecopay_heart.brands (user_id, lower(trim(name)));

COMMIT;
