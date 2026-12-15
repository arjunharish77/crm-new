-- Owner decision 14 December 2026 (docs/communications-p2/LEDGER.md, "simple do-not-contact flags replace
-- per-purpose consent for sending"; report docs/communications-p2/reports/DNC-FLAGS-REPORT.md):
-- four do-not-contact flags on every lead, their append-only change history, the workspace postal
-- address for marketing footers, and the lossless migration of today's opt-outs onto the flags.
--
--   "Lead"."doNotEmail" / "doNotCall" / "doNotSms" / "doNotWhatsapp"
--        boolean, NOT NULL, default false. CRM fields under the field-level permissions (keys are the
--        column names). Opportunities show their linked lead's flags (no copy).
--        Do not Email blocks every email to the lead (WP-J intent + claim, legacy B10 enqueue + claim,
--        P3 audiences, automations, bulk send); Do not Call blocks click-to-call, call campaigns and
--        voice-bot calls; Do not SMS / WhatsApp block those channels. Do not Email is also set by the
--        CRM itself (unsubscribe, hard bounce, complaint) on every lead of the workspace with the same
--        normalised address (P1 recipient-hash rules).
--   "LeadContactFlagChange"
--        APPEND-ONLY: one row per flag change of one lead: old and new value, source (USER, BULK,
--        UNSUBSCRIBE, UNSUBSCRIBE_UNDO, HARD_BOUNCE, COMPLAINT, SUPPRESSED_ADDRESS, LEGACY_LINK,
--        LEGACY_ADMIN, MIGRATION), actor (USER / SYSTEM / RECIPIENT / MIGRATION), the record it was
--        changed through, a reference (consent event, provider event, suppression, legacy row) and a
--        batch id. It is the audit of the system changes (which have no user to put in "AuditLog") and
--        the migration report (source MIGRATION, "sourceRef" names the legacy row). No address or
--        name is stored.
--   "CommunicationPreferenceSettings"."postalAddress"
--        the workspace postal address printed by {{system.postal_address}} in marketing footers
--        (WP-J refuses block templates with POSTAL_ADDRESS_REQUIRED until it is set).
--
-- Data migration (lossless, idempotent; the source tables are only read):
--   Do not Email := true for a lead when ANY of these holds:
--     a. a current WP-H consent state on EMAIL is OPTED_OUT (any scope) for the lead, for an opportunity
--        linked to it, or for a recipient whose address (P1 hash) is the lead's normalised email or
--        that is linked to the lead / its opportunity;
--     b. a legacy "CommunicationConsent" EMAIL row is OPTED_OUT (the old consent card / link);
--     c. a legacy "MarketingPreference" row is opted out (the old unsubscribe link, topic GENERAL);
--     d. an active tenant suppression ("CommunicationSuppressionEntry": hard bounce, complaint,
--        unsubscribe, manual) exists for the lead's normalised email.
--   Do not SMS / Do not WhatsApp := true when a current consent state or a legacy consent row on that
--   channel is OPTED_OUT for the lead (or its opportunity), or a legacy SMS/WhatsApp suppression holds
--   the lead's phone number. Do not Call is not migrated: the phone do-not-call list (PHONE suppression
--   and consent rows) keeps working on its own, as decided.
--   Each flag set writes one history row (source MIGRATION, actor MIGRATION, "sourceRef" = the first
--   source found). A lead that already has a MIGRATION row for that flag is never touched again, so a
--   re-run changes nothing (even after a user cleared the flag). Lead emails that are not plain ASCII
--   can't be matched in SQL (comm_normalize_email_ascii_v1 returns null): their addresses stay blocked by
--   the suppression list / recipient opt-out at send time; the report counts them.
--
-- Index: the address match uses the existing "Lead_dup_email_idx" ("tenantId", lower(btrim(email)))
-- (0117) at run time; the migration itself matches on the P1 hash. A history index serves the lead
-- card, the undo of an unsubscribe and the report.
--
-- Row security: "LeadContactFlagChange" uses the tenant policy shape of "Lead" / 0181 (enabled, not forced),
-- so the restricted runtime login sees one workspace. Grants: PUBLIC none; crm_app (if present) SELECT
-- and INSERT only; comm_service none. The table is append-only for every role (0181's trigger function
-- comm_preference_append_only; a cascade from deleting the workspace is allowed) and is listed in the
-- hardening lists (scripts/db-migrate-local.js, deploy/vps/sql/harden-db-roles.sql, check-db-roles.sql,
-- scripts/db-restricted-login-smoke.ts). The new "Lead" and settings columns inherit those tables' grants.
--
-- Timeouts as 0165-0196. The runner applies this file in one transaction. Works when run by the
-- non-superuser migration owner (no CREATEROLE, no BYPASSRLS). Idempotent.
set local lock_timeout = '5s';
set local statement_timeout = '300s';

-- ---------------------------------------------------------------------------------------------
-- 1. The four flags (constant default: no table rewrite).
-- ---------------------------------------------------------------------------------------------
alter table public."Lead"
  add column if not exists "doNotEmail" boolean not null default false,
  add column if not exists "doNotCall" boolean not null default false,
  add column if not exists "doNotSms" boolean not null default false,
  add column if not exists "doNotWhatsapp" boolean not null default false;

comment on column public."Lead"."doNotEmail" is 'Do not Email: blocks every email to this lead. Set by users (field permission doNotEmail) and by the CRM on unsubscribe, hard bounce and complaint (same normalised address).';
comment on column public."Lead"."doNotCall" is 'Do not Call: blocks click-to-call, call campaigns and voice-bot calls (manual only).';
comment on column public."Lead"."doNotSms" is 'Do not SMS: blocks SMS sends (manual only).';
comment on column public."Lead"."doNotWhatsapp" is 'Do not WhatsApp: blocks WhatsApp sends (manual only).';

-- ---------------------------------------------------------------------------------------------
-- 2. The workspace postal address (Settings > Messaging > Email preferences).
-- ---------------------------------------------------------------------------------------------
alter table public."CommunicationPreferenceSettings"
  add column if not exists "postalAddress" text;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'CommunicationPreferenceSettings_postal_address'
                 and conrelid = 'public."CommunicationPreferenceSettings"'::regclass) then
    alter table public."CommunicationPreferenceSettings" add constraint "CommunicationPreferenceSettings_postal_address" check (
      "postalAddress" is null or (char_length(btrim("postalAddress")) between 5 and 500 and "postalAddress" !~ '[\x00-\x09\x0b\x0c\x0e-\x1f\x7f<>]'));
  end if;
end $$;

-- ---------------------------------------------------------------------------------------------
-- 3. The change history (append-only).
-- ---------------------------------------------------------------------------------------------
create table if not exists public."LeadContactFlagChange" (
  "id" text primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "leadId" text not null check (char_length("leadId") between 1 and 128),
  "flag" text not null check ("flag" in ('doNotEmail', 'doNotCall', 'doNotSms', 'doNotWhatsapp')),
  "oldValue" boolean not null,
  "newValue" boolean not null,
  "source" text not null check ("source" in (
    'USER', 'BULK', 'UNSUBSCRIBE', 'UNSUBSCRIBE_UNDO', 'HARD_BOUNCE', 'COMPLAINT', 'SUPPRESSED_ADDRESS',
    'LEGACY_LINK', 'LEGACY_ADMIN', 'MIGRATION')),
  "actorKind" text not null check ("actorKind" in ('USER', 'SYSTEM', 'RECIPIENT', 'MIGRATION')),
  "actorUserId" text check ("actorUserId" is null or char_length("actorUserId") <= 128),
  "viaEntityType" text check ("viaEntityType" is null or "viaEntityType" in ('LEAD', 'OPPORTUNITY')),
  "viaEntityId" text check ("viaEntityId" is null or char_length("viaEntityId") between 1 and 128),
  "sourceRef" text check ("sourceRef" is null or "sourceRef" ~ '^[A-Za-z0-9._:-]{1,200}$'),
  "batchId" text check ("batchId" is null or char_length("batchId") <= 64),
  "createdAt" timestamptz not null default now(),
  constraint "LeadContactFlagChange_changes" check ("oldValue" is distinct from "newValue"),
  constraint "LeadContactFlagChange_user_actor" check ("actorKind" <> 'USER' or "actorUserId" is not null),
  constraint "LeadContactFlagChange_via" check (("viaEntityType" is null) = ("viaEntityId" is null))
);
create index if not exists "LeadContactFlagChange_lead"
  on public."LeadContactFlagChange" ("tenantId", "leadId", "createdAt" desc);
create index if not exists "LeadContactFlagChange_ref"
  on public."LeadContactFlagChange" ("tenantId", "sourceRef") where "sourceRef" is not null;

-- 0181's trigger functions: the database clock stamps "createdAt"; UPDATE / DELETE / TRUNCATE are refused
-- for every role (a DELETE cascading from removing the workspace is allowed).
drop trigger if exists comm_preference_stamp on public."LeadContactFlagChange";
create trigger comm_preference_stamp before insert on public."LeadContactFlagChange"
  for each row execute function public.comm_preference_stamp_recorded();
drop trigger if exists comm_preference_no_change on public."LeadContactFlagChange";
create trigger comm_preference_no_change before update or delete on public."LeadContactFlagChange"
  for each row execute function public.comm_preference_append_only();
drop trigger if exists comm_preference_no_truncate on public."LeadContactFlagChange";
create trigger comm_preference_no_truncate before truncate on public."LeadContactFlagChange"
  for each statement execute function public.comm_preference_append_only();
alter table public."LeadContactFlagChange" enable always trigger comm_preference_stamp;
alter table public."LeadContactFlagChange" enable always trigger comm_preference_no_change;
alter table public."LeadContactFlagChange" enable always trigger comm_preference_no_truncate;

-- Row security and explicit grants.
do $$
declare
  r record;
begin
  alter table public."LeadContactFlagChange" enable row level security;
  drop policy if exists tenant_scope on public."LeadContactFlagChange";
  create policy tenant_scope on public."LeadContactFlagChange"
    using ("tenantId" = nullif(current_setting('app.tenant_id', true), ''))
    with check ("tenantId" = nullif(current_setting('app.tenant_id', true), ''));
  revoke all on public."LeadContactFlagChange" from public;
  if exists (select 1 from pg_roles where rolname = 'crm_app') then
    grant select, insert on public."LeadContactFlagChange" to crm_app;
  end if;
  if exists (select 1 from pg_roles where rolname = 'comm_service') then
    revoke all on public."LeadContactFlagChange" from comm_service;
  end if;
  -- Append-only for every grantee but the owner (the hardening lists keep it so).
  for r in
    select distinct g.grantee from information_schema.role_table_grants g
     where g.table_schema = 'public' and g.table_name = 'LeadContactFlagChange'
       and g.privilege_type in ('UPDATE', 'DELETE', 'TRUNCATE') and g.grantee not in ('PUBLIC', current_user::text)
  loop
    execute format('revoke update, delete, truncate on public."LeadContactFlagChange" from %I', r.grantee);
  end loop;
end $$;

comment on table public."LeadContactFlagChange" is 'Append-only history of the four lead do-not-contact flags (who or what changed which flag, through which record, and why). Source MIGRATION rows are the 0197 migration report.';

-- ---------------------------------------------------------------------------------------------
-- 4. Data migration (see the header). One statement: targets -> history rows -> flags.
-- ---------------------------------------------------------------------------------------------
with relevant_tenants as (
  select "tenantId" from public."CommunicationConsentState" where status = 'OPTED_OUT'
  union select "tenantId" from public."CommunicationSuppressionEntry" where "revokedAt" is null
  union select "tenantId" from public."CommunicationConsent" where status = 'OPTED_OUT'
  union select "tenantId" from public."MarketingPreference" where "isOptedIn" = false
  union select "tenantId" from public."CommunicationSuppression" where channel in ('SMS', 'WHATSAPP')
),
lead_hash as (
  -- P1 hash of each lead's normalised email (plain ASCII only; others can't be matched in SQL).
  select l."tenantId", l.id as lead_id,
         encode(sha256(convert_to(public.comm_normalize_email_ascii_v1(l.email), 'UTF8')), 'hex') as hash
    from public."Lead" l
   where l."tenantId" in (select "tenantId" from relevant_tenants)
     and l.email is not null and public.comm_normalize_email_ascii_v1(l.email) is not null
),
entity_lead as (
  -- A consent / preference subject (LEAD or OPPORTUNITY) -> the lead it belongs to.
  select x."tenantId", x.entity_type, x.entity_id,
         case when x.entity_type = 'LEAD' then x.entity_id else o."leadId" end as lead_id
    from (
      select "tenantId", "entityType" as entity_type, "entityId" as entity_id from public."CommunicationRecipientLink"
      union select "tenantId", upper("entityType"), "entityId" from public."CommunicationConsent"
      union select "tenantId", "recordType", "recordId" from public."MarketingPreference"
      union select s."tenantId", split_part(s."subjectKey", ':', 2), substr(s."subjectKey", char_length(split_part(s."subjectKey", ':', 2)) + 4)
        from public."CommunicationConsentState" s where s."subjectKey" like 'e:%'
    ) x
    left join public."Opportunity" o on x.entity_type = 'OPPORTUNITY' and o."tenantId" = x."tenantId" and o.id = x.entity_id
   where x.entity_type in ('LEAD', 'OPPORTUNITY')
),
targets as (
  -- a. WP-H consent state, record subjects.
  select s."tenantId", el.lead_id, (case s.channel when 'EMAIL' then 'doNotEmail' when 'SMS' then 'doNotSms' else 'doNotWhatsapp' end) as flag,
         'consent-state:' || s."eventId" as ref, 1 as rank
    from public."CommunicationConsentState" s
    join entity_lead el on el."tenantId" = s."tenantId"
     and s."subjectKey" = 'e:' || el.entity_type || ':' || el.entity_id
   where s.status = 'OPTED_OUT' and s."subjectKey" like 'e:%'
  -- a. WP-H consent state, recipient subjects: by the lead's address ...
  union all
  select s."tenantId", lh.lead_id, 'doNotEmail', 'consent-state:' || s."eventId", 2
    from public."CommunicationConsentState" s
    join public."CommunicationRecipient" rc on rc."tenantId" = s."tenantId" and s."subjectKey" = 'r:' || rc.id
    join lead_hash lh on lh."tenantId" = s."tenantId" and lh.hash = rc."addressHash"
   where s.status = 'OPTED_OUT' and s.channel = 'EMAIL'
  -- ... and through the recipient's links to records.
  union all
  select s."tenantId", el.lead_id, 'doNotEmail', 'consent-state:' || s."eventId", 3
    from public."CommunicationConsentState" s
    join public."CommunicationRecipientLink" k on k."tenantId" = s."tenantId" and s."subjectKey" = 'r:' || k."recipientId"
    join entity_lead el on el."tenantId" = k."tenantId" and el.entity_type = k."entityType" and el.entity_id = k."entityId"
   where s.status = 'OPTED_OUT' and s.channel = 'EMAIL'
  -- b. legacy consent rows (EMAIL / SMS / WHATSAPP).
  union all
  select c."tenantId", el.lead_id, (case c.channel when 'EMAIL' then 'doNotEmail' when 'SMS' then 'doNotSms' else 'doNotWhatsapp' end),
         'CommunicationConsent:' || c.id, 4
    from public."CommunicationConsent" c
    join entity_lead el on el."tenantId" = c."tenantId" and el.entity_type = upper(c."entityType") and el.entity_id = c."entityId"
   where c.status = 'OPTED_OUT' and c.channel in ('EMAIL', 'SMS', 'WHATSAPP')
  -- c. legacy marketing preferences (the old unsubscribe link).
  union all
  select p."tenantId", el.lead_id, 'doNotEmail', 'MarketingPreference:' || p.id, 5
    from public."MarketingPreference" p
    join entity_lead el on el."tenantId" = p."tenantId" and el.entity_type = p."recordType" and el.entity_id = p."recordId"
   where p."isOptedIn" = false
  -- d. active tenant suppressions, by the lead's address.
  union all
  select e."tenantId", lh.lead_id, 'doNotEmail', 'suppression:' || e.id, 6
    from public."CommunicationSuppressionEntry" e
    join lead_hash lh on lh."tenantId" = e."tenantId" and lh.hash = e."addressHash"
   where e."revokedAt" is null and (e."expiresAt" is null or e."expiresAt" > now())
  -- legacy SMS / WhatsApp suppressions (STOP replies), by the lead's phone digits.
  union all
  select s."tenantId", l.id, (case s.channel when 'SMS' then 'doNotSms' else 'doNotWhatsapp' end), 'CommunicationSuppression:' || s.id, 7
    from public."CommunicationSuppression" s
    join public."Lead" l on l."tenantId" = s."tenantId" and l.phone is not null
     and regexp_replace(l.phone, '[^0-9]', '', 'g') = regexp_replace(s.address, '[^0-9]', '', 'g')
   where s.channel in ('SMS', 'WHATSAPP') and char_length(regexp_replace(s.address, '[^0-9]', '', 'g')) >= 6
),
picked as (
  select distinct on (t."tenantId", t.lead_id, t.flag) t."tenantId", t.lead_id, t.flag, t.ref
    from targets t
   where t.lead_id is not null and t.ref ~ '^[A-Za-z0-9._:-]{1,200}$'
   order by t."tenantId", t.lead_id, t.flag, t.rank, t.ref
),
eligible as (
  select p.* from picked p
    join public."Lead" l on l."tenantId" = p."tenantId" and l.id = p.lead_id
   where not (case p.flag when 'doNotEmail' then l."doNotEmail" when 'doNotSms' then l."doNotSms" else l."doNotWhatsapp" end)
     and not exists (select 1 from public."LeadContactFlagChange" h
                      where h."tenantId" = p."tenantId" and h."leadId" = p.lead_id and h.flag = p.flag and h.source = 'MIGRATION')
),
written as (
  insert into public."LeadContactFlagChange" ("id", "tenantId", "leadId", "flag", "oldValue", "newValue", "source", "actorKind", "sourceRef", "batchId")
  select gen_random_uuid()::text, e."tenantId", e.lead_id, e.flag, false, true, 'MIGRATION', 'MIGRATION', e.ref, 'migration-0197'
    from eligible e
  returning "tenantId", "leadId", flag
)
update public."Lead" l
   set "doNotEmail" = l."doNotEmail" or exists (select 1 from written w where w."tenantId" = l."tenantId" and w."leadId" = l.id and w.flag = 'doNotEmail'),
       "doNotSms" = l."doNotSms" or exists (select 1 from written w where w."tenantId" = l."tenantId" and w."leadId" = l.id and w.flag = 'doNotSms'),
       "doNotWhatsapp" = l."doNotWhatsapp" or exists (select 1 from written w where w."tenantId" = l."tenantId" and w."leadId" = l.id and w.flag = 'doNotWhatsapp')
 where (l."tenantId", l.id) in (select "tenantId", "leadId" from written);
