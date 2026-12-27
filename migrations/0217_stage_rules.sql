-- Rules for an opportunity type's stages (docs/crm/modules/core-records.md, 27 Dec 2026): the fields to fill
-- in before an opportunity moves there, the reasons to choose from when it is won or lost, and how long it
-- should stay.
--
-- One column on "StageDefinition" (its old, never used "slaDays" may hold numbers nobody chose) and one on
-- "OpportunityStageHistory" for the reason chosen from the list; its "notes" keeps the free text, as before.
-- Every existing stage starts without rules, so nothing changes until an admin sets one. An older image
-- ignores both columns.
--
-- Idempotent. One transaction (the runner's).
set local lock_timeout = '5s';
set local statement_timeout = '60s';

alter table public."StageDefinition" add column if not exists "rules" jsonb not null default '{}'::jsonb;
alter table public."OpportunityStageHistory" add column if not exists "reason" text;
