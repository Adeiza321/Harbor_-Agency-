-- Screening lessons need a person's approval before the AI uses them.
-- Until now every lesson learned from a status update went straight into screening, so a client's
-- rejection reason became a must-have for the next candidates with no human check. Now:
--   active = approved and in use. New lessons start switched off (waiting for review).
--   reviewed_by / reviewed_at = who approved or switched it off, and when. Unreviewed + inactive =
--   waiting for review. Lessons already in use stay in use and show as "not reviewed yet".
-- Additive only, so it can go through apply_migration.

alter table public.screening_lessons alter column active set default false;
alter table public.screening_lessons add column if not exists reviewed_by uuid references public.profiles(id) on delete set null;
alter table public.screening_lessons add column if not exists reviewed_at timestamptz;
create index if not exists screening_lessons_reviewed_by_idx on public.screening_lessons(reviewed_by);

-- Lessons already switched off were replaced by newer ones: count them as reviewed, not waiting.
update public.screening_lessons set reviewed_at = updated_at where active = false and reviewed_at is null;
