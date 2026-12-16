-- Call dispositions: full control and history (owner decisions, 16 Dec 2026).
--
--   1. "DispositionField": fields an admin adds to the Disposition form (short text, long text, number,
--      date, date and time, dropdown, multi-select, yes/no), optionally written into a lead or opportunity
--      field ("targetEntity" LEAD | OPPORTUNITY, "targetField" a base field key or customFields.<key>).
--   2. "DispositionOutcome": per outcome and sub-outcome
--        "fieldSettings"      jsonb { fieldKey: "HIDDEN" | "SHOWN" | "REQUIRED" } for the five built-in fields
--                             and the added ones; null = for a top-level outcome the old behaviour (built-ins
--                             shown, "requiredFields" mandatory, added fields hidden), for a sub-outcome its
--                             outcome's settings;
--        "leadStatusKey"      the lead status to set; null = for a sub-outcome its outcome's, otherwise no
--                             change; '' = no change (explicit);
--        "opportunityStages"  jsonb { opportunityTypeId: stageId } ('' = no change); null = as for leadStatusKey;
--        "subOutcomeRequired" a sub-outcome must be picked when the outcome has active ones.
--   3. "DispositionSettings": one row per workspace, "mappingEnabled" (status / stage / field write-back).
--   4. "CallDisposition": "fieldValues" (added fields), "subOutcomeId"/"outcomeName" kept for history, and
--      "dispositionActivityId", the "Call Disposition" activity that shows the outcome on the timelines.
--   5. A CRM-made activity type "Call Disposition" (systemKey CALL_DISPOSITION), created on first use like
--      the other system types; the partial unique index covers the new key. Outcomes logged before this
--      release get their activity here, so history is complete.
--   6. The default types "Call (logged manually)" and "Email (logged manually)" are deleted in every
--      workspace with every activity logged with them (owner decision: delete types and activities).
--      Everything that points at those activities or types (found from the database's own foreign keys)
--      is cleared first (nullable columns) or deleted (required or generated columns), plus notes and
--      custom field values stored by record id. Audit history is kept.
--
-- Row security: the two new tables are tenant tables with the `tenant_scope` policy, enabled AND forced.
-- Grants: crm_app when it exists (SELECT, INSERT, UPDATE, DELETE), nothing to comm_service or PUBLIC.
-- Data steps run workspace by workspace with app.tenant_id set, so they also work on forced tables when run
-- by the non-superuser migration owner (no BYPASSRLS). Idempotent. One transaction (the runner's).
set local lock_timeout = '5s';
set local statement_timeout = '600s';

-- ---------------------------------------------------------------------------------------------
-- 1-4. Schema.
-- ---------------------------------------------------------------------------------------------
create table if not exists public."DispositionField" (
  id text primary key,
  "tenantId" text not null references public."Tenant"(id),
  key text not null,
  label text not null,
  type text not null check (type in ('TEXT', 'LONG_TEXT', 'NUMBER', 'DATE', 'DATETIME', 'DROPDOWN', 'MULTI_SELECT', 'BOOLEAN')),
  options jsonb not null default '[]',
  "targetEntity" text check ("targetEntity" in ('LEAD', 'OPPORTUNITY')),
  "targetField" text,
  "order" integer not null default 0,
  "isActive" boolean not null default true,
  "createdAt" timestamptz not null default now(),
  "updatedAt" timestamptz not null default now(),
  unique ("tenantId", key),
  check (("targetEntity" is null) = ("targetField" is null))
);
create index if not exists "DispositionField_tenant_idx" on public."DispositionField" ("tenantId", "order");

create table if not exists public."DispositionSettings" (
  "tenantId" text primary key references public."Tenant"(id),
  "mappingEnabled" boolean not null default false,
  "updatedAt" timestamptz not null default now()
);

alter table public."DispositionOutcome" add column if not exists "fieldSettings" jsonb;
alter table public."DispositionOutcome" add column if not exists "leadStatusKey" text;
alter table public."DispositionOutcome" add column if not exists "opportunityStages" jsonb;
alter table public."DispositionOutcome" add column if not exists "subOutcomeRequired" boolean not null default true;

alter table public."CallDisposition" add column if not exists "fieldValues" jsonb not null default '{}';
alter table public."CallDisposition" add column if not exists "dispositionActivityId" text references public."Activity"(id) on delete set null;
create index if not exists "CallDisposition_disposition_activity_idx" on public."CallDisposition" ("dispositionActivityId") where "dispositionActivityId" is not null;

do $$
declare
  t text;
  tables constant text[] := array['DispositionField', 'DispositionSettings'];
begin
  foreach t in array tables loop
    execute format('alter table public.%I enable row level security', t);
    execute format('alter table public.%I force row level security', t);
    execute format('drop policy if exists tenant_scope on public.%I', t);
    execute format('create policy tenant_scope on public.%I using ("tenantId" = nullif(current_setting(''app.tenant_id'', true), '''')) with check ("tenantId" = nullif(current_setting(''app.tenant_id'', true), ''''))', t);
    execute format('revoke all on public.%I from public', t);
    if exists (select 1 from pg_roles where rolname = 'crm_app') then
      execute format('grant select, insert, update, delete on public.%I to crm_app', t);
    end if;
    if exists (select 1 from pg_roles where rolname = 'comm_service') then
      execute format('revoke all on public.%I from comm_service', t);
    end if;
  end loop;
end $$;

-- ---------------------------------------------------------------------------------------------
-- 5. The "Call Disposition" system activity type, and activities for outcomes logged before.
-- ---------------------------------------------------------------------------------------------
drop index if exists "ActivityType_tenant_systemKey_key";
create unique index "ActivityType_tenant_systemKey_key" on public."ActivityType" ("tenantId", "systemKey")
  where "systemKey" in ('CALL', 'EMAIL', 'WHATSAPP', 'SMS', 'PAGE_VISIT', 'FORM_SUBMISSION', 'CALL_DISPOSITION');

do $$
declare
  tenant record;
  type_id text;
  object_id text;
begin
  for tenant in select distinct cd."tenantId" as id from public."CallDisposition" cd where cd."dispositionActivityId" is null loop
    perform set_config('app.tenant_id', tenant.id, true);
    select id into type_id from public."ActivityType" where "tenantId" = tenant.id and "systemKey" = 'CALL_DISPOSITION' limit 1;
    if type_id is null then
      select "objectId" into object_id from public."ActivityType" where "tenantId" = tenant.id order by "createdAt" asc limit 1;
      if object_id is null then
        select id into object_id from public."ObjectDefinition" where "tenantId" = tenant.id and name = 'activity' limit 1;
      end if;
      continue when object_id is null;
      type_id := gen_random_uuid()::text;
      insert into public."ActivityType" (id, "tenantId", "objectId", name, icon, color, "defaultOutcome", "defaultSLA", "order", "isActive", "systemKey", "isSystem", "createdAt", "updatedAt")
      values (
        type_id, tenant.id, object_id,
        case when exists (select 1 from public."ActivityType" where "tenantId" = tenant.id and lower(name) = 'call disposition') then 'Call Disposition (system)' else 'Call Disposition' end,
        'ClipboardCheck', '#0ea5e9', 'SUCCESS', null, 100, true, 'CALL_DISPOSITION', true, now(), now()
      );
    end if;
    select "objectId" into object_id from public."ActivityType" where id = type_id;

    with pending as (
      select cd.id as disposition_id, gen_random_uuid()::text as activity_id, cd.*,
             o.name as outcome_name, parent.name as parent_name
      from public."CallDisposition" cd
      left join public."DispositionOutcome" o on o.id = cd."dispositionOutcomeId"
      left join public."DispositionOutcome" parent on parent.id = o."parentOutcomeId"
      where cd."tenantId" = tenant.id and cd."dispositionActivityId" is null
        and (cd."leadId" is not null or cd."opportunityId" is not null)
        and exists (select 1 from public."User" u where u.id = cd."createdBy")
    ),
    inserted as (
      insert into public."Activity" (id, "tenantId", "objectId", "typeId", "leadId", "opportunityId", outcome, notes, "completedAt", "slaStatus", "isRecurring", "createdBy", "createdAt", "updatedAt")
      select p.activity_id, tenant.id, object_id, type_id, p."leadId", p."opportunityId", null,
             concat_ws(E'\n',
               'Outcome: ' || coalesce(case when p.parent_name is not null then p.parent_name || ' > ' || p.outcome_name else p.outcome_name end, 'Removed outcome'),
               case when p."interestLevel" is not null then 'Interest level: ' || p."interestLevel" end,
               case when p."nextAction" is not null then 'Next action: ' || p."nextAction" end,
               case when p."callbackAt" is not null then 'Callback: ' || to_char(p."callbackAt" at time zone 'Asia/Kolkata', 'DD Mon YYYY HH24:MI') || ' IST' end,
               case when p."reasonLost" is not null then 'Reason lost: ' || p."reasonLost" end,
               case when p.notes is not null then 'Notes: ' || p.notes end),
             p."createdAt", 'MET', false, p."createdBy", p."createdAt", p."createdAt"
      from pending p
      returning id
    )
    update public."CallDisposition" cd set "dispositionActivityId" = p.activity_id
    from pending p
    where cd.id = p.disposition_id and p.activity_id in (select id from inserted);
  end loop;
end $$;

-- ---------------------------------------------------------------------------------------------
-- 6. Delete "Call (logged manually)" and "Email (logged manually)" with their activities.
-- ---------------------------------------------------------------------------------------------
do $$
declare
  tenant record;
  ref record;
  type_ids text[];
  activity_ids text[];
  ref_nullable boolean;
begin
  for tenant in
    select distinct "tenantId" as id from public."ActivityType"
    where "systemKey" is null and name in ('Call (logged manually)', 'Email (logged manually)')
  loop
    perform set_config('app.tenant_id', tenant.id, true);
    select array_agg(id) into type_ids from public."ActivityType"
      where "tenantId" = tenant.id and "systemKey" is null and name in ('Call (logged manually)', 'Email (logged manually)');
    select coalesce(array_agg(id), '{}') into activity_ids from public."Activity" where "tenantId" = tenant.id and "typeId" = any(type_ids);

    -- Notes stored on these activities (by record id; "Note"."activityReferenceId" is a generated column
    -- referencing them, so the notes go first).
    if cardinality(activity_ids) > 0 then
      delete from public."Note" where "tenantId" = tenant.id and upper("entityType") = 'ACTIVITY' and "entityId" = any(activity_ids);
    end if;

    -- Everything else that points at these activities or types, found from the foreign keys (single-column).
    -- A generated column can't be cleared, so its rows are deleted.
    for ref in
      select c.conrelid::regclass as tbl, a.attname as col, c.confrelid::regclass as target, (a.attnotnull or a.attgenerated <> '') as not_null
      from pg_constraint c
      join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[1]
      where c.contype = 'f' and array_length(c.conkey, 1) = 1
        and c.confrelid in ('public."Activity"'::regclass, 'public."ActivityType"'::regclass)
        and c.conrelid not in ('public."Activity"'::regclass)
    loop
      ref_nullable := not ref.not_null;
      if ref.target = 'public."Activity"'::regclass and cardinality(activity_ids) > 0 then
        if ref_nullable then
          execute format('update %s set %I = null where %I::text = any($1)', ref.tbl, ref.col, ref.col) using activity_ids;
        else
          execute format('delete from %s where %I::text = any($1)', ref.tbl, ref.col) using activity_ids;
        end if;
      elsif ref.target = 'public."ActivityType"'::regclass then
        if ref_nullable then
          execute format('update %s set %I = null where %I::text = any($1)', ref.tbl, ref.col, ref.col) using type_ids;
        else
          execute format('delete from %s where %I::text = any($1)', ref.tbl, ref.col) using type_ids;
        end if;
      end if;
    end loop;

    -- Custom field values, stored by record id without a foreign key.
    if cardinality(activity_ids) > 0 then
      if to_regclass('public."CustomFieldValue"') is not null then
        execute 'delete from public."CustomFieldValue" where "tenantId" = $1 and upper("objectType") = ''ACTIVITY'' and "recordId" = any($2)' using tenant.id, activity_ids;
      end if;
      delete from public."Activity" where "tenantId" = tenant.id and id = any(activity_ids);
    end if;
    delete from public."ActivityType" where "tenantId" = tenant.id and id = any(type_ids);
  end loop;
end $$;

comment on table public."DispositionField" is 'Fields an admin adds to the Disposition form; optional write-back into a lead or opportunity field (16 Dec 2026).';
comment on table public."DispositionSettings" is 'Per workspace: whether outcomes update lead status, opportunity stage and mapped fields (16 Dec 2026).';
