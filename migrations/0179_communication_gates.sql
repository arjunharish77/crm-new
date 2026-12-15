-- Communications P2 WP-A (docs/communications-p2/P2_PLAN.md §5 WP-A, §7.3, §8 M2-2; spec §4, D09, D23):
-- the Communications feature keys in the existing module registry, and the platform emergency stop.
-- Additive only: catalog rows, one new platform table, one trigger function and one policy. No
-- existing table, grant or policy changes. No role, password or LOGIN appears here.
--
-- 1. "PlatformModule" rows (category COMMUNICATIONS). No "TenantModuleEntitlement" row is written for
--    any workspace: for these keys a missing row means OFF in the CRM code
--    (src/lib/module-availability.ts moduleStatusWhenNoRow; audit F13 keeps "missing = ENABLED" for
--    the rest of the catalog). New workspaces get an explicit DISABLED row at provisioning
--    (OFF_BY_DEFAULT_MODULE_KEYS). COMMUNICATIONS_EMAIL_CAMPAIGNS is the P3 hook (NOT_BUILT: it can't
--    be switched on). COMMUNICATIONS_EMAIL_DOMAINS stays in "CommunicationDomainSettings" (0173).
--    The previous CRM image does not read these keys anywhere except the module screens, where it
--    would show them as enabled until rows exist (cosmetic; nothing sends through them).
-- 2. "CommunicationEmergencyStop": a singleton the Super Admin sets (audited in PlatformAuditLog).
--    While active, every tenant communication is held: new enqueues are recorded as SUPPRESSED with
--    the reason, the legacy B10 worker claims nothing, and the service claim path holds tenant rows
--    (src/lib/server/comm-gates.ts). Platform authentication/system mail is never affected (D23).
--    Row security: enabled, with a SELECT-only policy open to every login (the restricted tenant
--    runtime and worker transactions read it on their own connection); no write policy, so only the
--    owner path changes it. The singleton row can't be deleted or truncated (a missing row would
--    otherwise read as "not stopped").
--
-- Timeouts as 0165-0178. The runner applies this file in one transaction. Works when run by the
-- non-superuser migration owner (no CREATEROLE, no BYPASSRLS needed). Idempotent.
set local lock_timeout = '5s';
set local statement_timeout = '60s';

-- ---------------------------------------------------------------------------------------------
-- 1. Feature keys (default off through the code rule; no entitlement rows).
-- ---------------------------------------------------------------------------------------------
insert into public."PlatformModule" ("key", "name", "description", "category", "isCore") values
  ('COMMUNICATIONS_EMAIL', 'Email through Unnatify', 'Business email through the Unnatify Communications service (Amazon SES) from verified domains. Needed by every other Communications email feature.', 'COMMUNICATIONS', false),
  ('COMMUNICATIONS_EMAIL_BULK', 'Bulk email', 'Basic bulk email to a selected list of records, in bounded batches.', 'COMMUNICATIONS', false),
  ('COMMUNICATIONS_EMAIL_WORKFLOW', 'Workflow email', 'The automation send-email step sends through the Communications service.', 'COMMUNICATIONS', false),
  ('COMMUNICATIONS_EMAIL_API', 'Email by API', 'API-key callers can send email through the Communications service (also needs API access).', 'COMMUNICATIONS', false),
  ('COMMUNICATIONS_EMAIL_CAMPAIGNS', 'Email campaigns', 'Full email campaigns (scheduling, approval, A/B). Planned for phase P3.', 'COMMUNICATIONS', false)
on conflict ("key") do nothing;

-- ---------------------------------------------------------------------------------------------
-- 2. Platform emergency stop (singleton).
-- ---------------------------------------------------------------------------------------------
create table if not exists public."CommunicationEmergencyStop" (
  id text primary key default 'singleton' check (id = 'singleton'),
  active boolean not null default false,
  reason text check (reason is null or char_length(reason) between 5 and 1000),
  "startedBy" text check ("startedBy" is null or char_length("startedBy") <= 64),
  "startedAt" timestamptz,
  "liftedBy" text check ("liftedBy" is null or char_length("liftedBy") <= 64),
  "liftedAt" timestamptz,
  "liftReason" text check ("liftReason" is null or char_length("liftReason") between 5 and 1000),
  version integer not null default 0 check (version >= 0),
  "updatedAt" timestamptz not null default now(),
  constraint "CommunicationEmergencyStop_active_has_start" check (not active or ("startedAt" is not null and "startedBy" is not null and reason is not null))
);
insert into public."CommunicationEmergencyStop" (id) values ('singleton') on conflict (id) do nothing;

create or replace function public.comm_emergency_stop_keep_row() returns trigger
language plpgsql security invoker set search_path = pg_catalog, public as $$
begin
  raise exception 'COMM_EMERGENCY_STOP_ROW_REQUIRED' using errcode = '55000';
end $$;
revoke execute on function public.comm_emergency_stop_keep_row() from public;

drop trigger if exists comm_emergency_stop_no_delete on public."CommunicationEmergencyStop";
create trigger comm_emergency_stop_no_delete before delete on public."CommunicationEmergencyStop"
  for each row execute function public.comm_emergency_stop_keep_row();
drop trigger if exists comm_emergency_stop_no_truncate on public."CommunicationEmergencyStop";
create trigger comm_emergency_stop_no_truncate before truncate on public."CommunicationEmergencyStop"
  for each statement execute function public.comm_emergency_stop_keep_row();
alter table public."CommunicationEmergencyStop" enable always trigger comm_emergency_stop_no_delete;
alter table public."CommunicationEmergencyStop" enable always trigger comm_emergency_stop_no_truncate;

alter table public."CommunicationEmergencyStop" enable row level security;
drop policy if exists comm_emergency_stop_read on public."CommunicationEmergencyStop";
create policy comm_emergency_stop_read on public."CommunicationEmergencyStop" for select using (true);

comment on table public."CommunicationEmergencyStop" is 'P2 WP-A platform emergency stop for tenant communications (singleton). Readable by every login; written only by the CRM owner path (Super Admin, audited in PlatformAuditLog).';
