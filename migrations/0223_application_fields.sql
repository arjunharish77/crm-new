-- Custom fields for applications (docs/crm/APPLICATION_FIELDS_PLAN.md; owner, 30 Dec 2026).
--
-- Every workspace gets the object "application", beside lead, opportunity and activity, so that fields can be
-- set up for it; new workspaces get it when they are made. The values use the tables that are there already.
-- One new column on "ApplicationStage": the fields that must be filled in before an application enters the stage.
-- No existing row is changed. An older image ignores both.
--
-- Idempotent. One transaction (the runner's).
set local lock_timeout = '5s';
set local statement_timeout = '60s';

insert into public."ObjectDefinition" (id, "tenantId", name, label, "isCustom", "createdAt", "updatedAt")
select gen_random_uuid()::text, t.id, 'application', 'Application', false, now(), now()
  from public."Tenant" t
on conflict ("tenantId", name) do nothing;

-- Ids of "FieldDefinition" rows. One that was deleted since, or belongs to another programme, asks for nothing.
alter table public."ApplicationStage" add column if not exists "requiredFieldIds" jsonb not null default '[]'::jsonb;
