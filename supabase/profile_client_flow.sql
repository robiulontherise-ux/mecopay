-- Client profile flow: canonical review status only.
-- Country/language are a pure frontend concern (IP detection + locale selector)
-- and are intentionally not stored in the database.
-- Applied 2026-12-01. Safe to re-run.

-- Earlier saves wrote 'pending'; the client flow now uses 'under_review'.
update mecopay_heart.profiles
set verification_status = 'under_review', updated_at = now()
where verification_status = 'pending';

-- Remove the columns added earlier in this change (they were never populated).
alter table mecopay_heart.profiles drop column if exists country;
alter table mecopay_heart.profiles drop column if exists language;
