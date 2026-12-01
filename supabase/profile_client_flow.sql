-- Client profile flow: country/language fields + canonical review status.
-- Applied 2026-12-01. Safe to re-run.

alter table mecopay_heart.profiles add column if not exists country text;
alter table mecopay_heart.profiles add column if not exists language text;

-- Earlier saves wrote 'pending'; the client flow now uses 'under_review'.
update mecopay_heart.profiles
set verification_status = 'under_review', updated_at = now()
where verification_status = 'pending';
