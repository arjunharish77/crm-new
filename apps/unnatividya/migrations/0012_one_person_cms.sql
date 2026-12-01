-- One-person CMS (FACTS_CMS_TOOLS_PLAN_2026-11, Wave 2, answers Q5–Q10).
-- Only administrators work in the CMS, and every change is Save draft → Preview → Publish.
-- There is no submit-for-review step. Nothing below deletes content: anything waiting for review
-- becomes the record's draft, and drafts that cannot stay open are kept in the revision history.

-- Q6: administrators only. Editor and Viewer accounts can no longer sign in, and their open
-- sessions end now.
update cms_user set is_active = false, session_valid_after = now(), updated_at = now()
  where role <> 'ADMIN' and is_active;

-- New history states: a waiting proposal that became a draft, and a draft that was discarded
-- (kept so nothing typed is ever lost).
alter table catalog_revision drop constraint if exists catalog_revision_status_check;
alter table catalog_revision add constraint catalog_revision_status_check
  check (status in ('NEEDS_REVIEW', 'APPLIED', 'REJECTED', 'MOVED_TO_DRAFT', 'DISCARDED'));
alter table article_revision drop constraint if exists article_revision_status_check;
alter table article_revision add constraint article_revision_status_check
  check (status in ('DRAFT', 'NEEDS_REVIEW', 'APPLIED', 'REJECTED', 'DISCARDED'));
alter table guide_revision drop constraint if exists guide_revision_status_check;
alter table guide_revision add constraint guide_revision_status_check
  check (status in ('DRAFT', 'NEEDS_REVIEW', 'APPLIED', 'REJECTED', 'DISCARDED'));

-- Catalog drafts: one shared draft per course or university (it was one per account).
alter table catalog_working_draft alter column created_by drop not null;
alter table catalog_working_draft drop constraint if exists catalog_working_draft_created_by_fkey;
alter table catalog_working_draft add constraint catalog_working_draft_created_by_fkey
  foreign key (created_by) references cms_user(id) on delete set null;
alter table catalog_working_draft drop constraint if exists catalog_working_draft_created_by_entity_type_entity_id_key;

-- Older duplicate drafts of the same record go into history.
with ranked as (
  select d.*, row_number() over (partition by entity_type, entity_id order by updated_at desc, id) as rn
  from catalog_working_draft d
)
insert into catalog_revision (entity_type, entity_id, base_snapshot, proposed_content, reason, status, created_by, review_note, created_at, reviewed_at)
select entity_type, entity_id, base_snapshot, proposed_content, coalesce(nullif(reason, ''), 'Draft'), 'DISCARDED', created_by,
  'An older draft of this record, kept in history when drafts became one per record.', updated_at, now()
from ranked where rn > 1;
delete from catalog_working_draft d using (
  select id, row_number() over (partition by entity_type, entity_id order by updated_at desc, id) as rn from catalog_working_draft
) ranked where d.id = ranked.id and ranked.rn > 1;

-- Proposals waiting for review become drafts. Per record, the newest of (its waiting proposals,
-- its draft) becomes the draft; every other one stays in history.
with newest as (
  select distinct on (entity_type, entity_id) *
  from catalog_revision where status = 'NEEDS_REVIEW'
  order by entity_type, entity_id, created_at desc, id
), replaced as (
  -- A draft older than the newest waiting proposal is kept in history.
  insert into catalog_revision (entity_type, entity_id, base_snapshot, proposed_content, reason, status, created_by, review_note, created_at, reviewed_at)
  select d.entity_type, d.entity_id, d.base_snapshot, d.proposed_content, coalesce(nullif(d.reason, ''), 'Draft'), 'DISCARDED', d.created_by,
    'A draft replaced by a newer proposal when the review step was removed.', d.updated_at, now()
  from catalog_working_draft d join newest n on n.entity_type = d.entity_type and n.entity_id = d.entity_id
  where d.updated_at < n.created_at
  returning entity_type, entity_id
), cleared as (
  delete from catalog_working_draft d using replaced r
  where d.entity_type = r.entity_type and d.entity_id = r.entity_id
  returning d.entity_type, d.entity_id
)
insert into catalog_working_draft (entity_type, entity_id, created_by, base_snapshot, proposed_content, reason, updated_at)
select n.entity_type, n.entity_id, n.created_by, n.base_snapshot, n.proposed_content, n.reason, n.created_at
from newest n
where not exists (
  select 1 from catalog_working_draft d
  where d.entity_type = n.entity_type and d.entity_id = n.entity_id
    and not exists (select 1 from cleared c where c.entity_type = d.entity_type and c.entity_id = d.entity_id)
);
update catalog_revision set status = 'MOVED_TO_DRAFT', reviewed_at = now(),
  review_note = 'Waiting for review when the review step was removed; moved to the record''s draft (or kept here if a newer draft existed).'
  where status = 'NEEDS_REVIEW';
create unique index if not exists catalog_working_draft_record_idx on catalog_working_draft(entity_type, entity_id);

-- A course or university is either published or not; "waiting for review" is no longer a state.
update course set status = 'DRAFT', updated_at = now() where status = 'NEEDS_REVIEW';
update university set status = 'DRAFT', updated_at = now() where status = 'NEEDS_REVIEW';

-- Articles and guides: one shared draft each. Unscheduled waiting revisions become the draft
-- (the newest wins); the rest stay in history. Scheduled revisions keep their schedule.
drop index if exists article_revision_open_draft_idx;
with ranked as (
  select id, status, row_number() over (partition by article_id order by updated_at desc, created_at desc, id) as rn
  from article_revision where status = 'DRAFT' or (status = 'NEEDS_REVIEW' and scheduled_for is null)
)
update article_revision r set
  status = case when ranked.rn = 1 then 'DRAFT' else 'DISCARDED' end,
  review_note = case when ranked.rn = 1 then r.review_note
    else 'Kept in history when drafts became one per article and the review step was removed.' end,
  reviewed_at = case when ranked.rn = 1 then r.reviewed_at else now() end,
  updated_at = now()
from ranked where r.id = ranked.id and (ranked.rn > 1 or ranked.status = 'NEEDS_REVIEW');
create unique index if not exists article_revision_one_draft_idx on article_revision(article_id) where status = 'DRAFT';

drop index if exists guide_revision_open_draft_idx;
with ranked as (
  select id, status, row_number() over (partition by guide_id order by updated_at desc, created_at desc, id) as rn
  from guide_revision where status in ('DRAFT', 'NEEDS_REVIEW')
)
update guide_revision r set
  status = case when ranked.rn = 1 then 'DRAFT' else 'DISCARDED' end,
  review_note = case when ranked.rn = 1 then r.review_note
    else 'Kept in history when drafts became one per guide and the review step was removed.' end,
  reviewed_at = case when ranked.rn = 1 then r.reviewed_at else now() end,
  updated_at = now()
from ranked where r.id = ranked.id and (ranked.rn > 1 or ranked.status = 'NEEDS_REVIEW');
create unique index if not exists guide_revision_one_draft_idx on guide_revision(guide_id) where status = 'DRAFT';

-- Q2/Q7: verification status of each course fact block (fees, eligibility, curriculum).
-- "Verified" holds while the block still has the value that was verified and is under 90 days
-- old. The last "Check source now" result is kept next to it.
create table if not exists catalog_fact_check (
  entity_type text not null check (entity_type in ('course', 'university')),
  entity_id text not null,
  block text not null check (block in ('fees', 'eligibility', 'curriculum')),
  verified_hash text,
  verified_at timestamptz,
  verified_by uuid references cms_user(id) on delete set null,
  verified_source_url text,
  source_checked_at timestamptz,
  source_result text check (source_result in ('MATCH', 'DIFFERENT', 'REVIEW', 'UNREACHABLE')),
  source_url text,
  source_findings jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now(),
  primary key (entity_type, entity_id, block)
);
