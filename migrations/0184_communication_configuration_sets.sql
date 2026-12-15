-- Communications P2 WP-F (docs/communications-p2/P2_PLAN.md §5, §7.1, §8 M2-1 remainder;
-- p2-1-tenant-domains.md §1, §3 and task 1.5): the registry of each workspace's two SES configuration
-- sets, which 0173 left out of the domain-setup slice.
--
--   "CommunicationConfigurationSet"  one row per workspace SES tenant and profile:
--                                    TX  -> unnatify-prod-tenant-<opaque>-tx   (transactional/business)
--                                    MKT -> unnatify-prod-tenant-<opaque>-mkt  (marketing, P3)
--                                    Desired: reputation metrics on, sending enabled, event destination
--                                    crm-email-events -> unnatify-ses-events with the seven P1 event
--                                    types, associated with the workspace's SES tenant. The row holds
--                                    the observed state, the drift codes and the lifecycle state:
--                                      PENDING          never confirmed ready; the CRM asks the
--                                                       provisioner to create what is missing
--                                      READY            exactly as desired (confirmed by reads)
--                                      DRIFTED          was READY, now differs (detection only; never
--                                                       re-created or changed automatically)
--                                      REVIEW_REQUIRED  exists without our tags, or with settings the
--                                                       provisioner may not change (no update calls)
--                                      FAILED           the last creation attempt failed permanently
--                                                       (e.g. AccessDenied before the IAM statement);
--                                                       retried at the domain's next check
--
-- The name is tied to the SES tenant's opaque id by a check plus a composite foreign key to
-- ("tenantId", "id", "opaqueId") of "CommunicationSesTenant", so a row can never name another
-- workspace's set. trackingEnabled is pinned to false (no open/click in WP-F; P3 decides).
--
-- Additive only: one new table, one new unique index on an existing table (a superset of its
-- primary key, so it can never fail on existing rows), one policy. No grant, role, password or
-- LOGIN. Row security as 0173: the CRM tenant policy, enabled not forced (owner-path provisioning
-- operations keep working). The provisioner's observations stay in the append-only
-- "CommunicationDomainCheck" history (the report's observed JSON carries configurationSets).
--
-- Timeouts as 0165-0173. Idempotent (if not exists / drop policy if exists). Works when run by the
-- non-superuser migration owner (no CREATEROLE, no BYPASSRLS needed).
set local lock_timeout = '5s';
set local statement_timeout = '60s';

-- The composite target of the foreign key below ("id" is already unique, so this always succeeds).
create unique index if not exists "CommunicationSesTenant_tenant_id_opaque_key"
  on public."CommunicationSesTenant" ("tenantId", "id", "opaqueId");

create table if not exists public."CommunicationConfigurationSet" (
  "id" text primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "sesTenantId" text not null,
  "opaqueId" text not null check ("opaqueId" ~ '^[a-z0-9]{12}$'),
  "awsAccountId" text not null check ("awsAccountId" ~ '^[0-9]{12}$'),
  "region" text not null check ("region" = 'ap-south-1'),
  "name" text not null check ("name" ~ '^unnatify-prod-tenant-[a-z0-9]{12}-(tx|mkt)$'),
  "profile" text not null check ("profile" in ('TX', 'MKT')),
  "trackingEnabled" boolean not null default false check ("trackingEnabled" = false),
  "state" text not null default 'PENDING' check ("state" in ('PENDING', 'READY', 'DRIFTED', 'REVIEW_REQUIRED', 'FAILED')),
  "observedExists" boolean,
  "tagsOk" boolean,
  "sendingEnabled" boolean,
  "reputationMetricsEnabled" boolean,
  "eventDestinationState" text check ("eventDestinationState" is null or "eventDestinationState" in ('MISSING', 'OK', 'MISMATCH')),
  "associationPresent" boolean,
  "driftCodes" text[] not null default '{}'::text[],
  "lastErrorCode" text check ("lastErrorCode" is null or "lastErrorCode" ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  "lastObservedAt" timestamptz,
  "readyAt" timestamptz,
  "createdAt" timestamptz not null default now(),
  "updatedAt" timestamptz not null default now(),
  constraint "CommunicationConfigurationSet_name_matches" check (
    "name" = 'unnatify-prod-tenant-' || "opaqueId" || case "profile" when 'TX' then '-tx' else '-mkt' end),
  constraint "CommunicationConfigurationSet_ses_tenant_fk" foreign key ("tenantId", "sesTenantId", "opaqueId")
    references public."CommunicationSesTenant" ("tenantId", "id", "opaqueId") on delete cascade,
  constraint "CommunicationConfigurationSet_account_region_name_key" unique ("awsAccountId", "region", "name"),
  constraint "CommunicationConfigurationSet_ses_tenant_profile_key" unique ("sesTenantId", "profile"),
  constraint "CommunicationConfigurationSet_tenant_id_key" unique ("tenantId", "id"),
  constraint "CommunicationConfigurationSet_ready_has_time" check ("state" not in ('READY', 'DRIFTED') or "readyAt" is not null)
);
create index if not exists "CommunicationConfigurationSet_tenant"
  on public."CommunicationConfigurationSet" ("tenantId", "profile");

alter table public."CommunicationConfigurationSet" enable row level security;
drop policy if exists tenant_scope on public."CommunicationConfigurationSet";
create policy tenant_scope on public."CommunicationConfigurationSet"
  using ("tenantId" = nullif(current_setting('app.tenant_id', true), ''))
  with check ("tenantId" = nullif(current_setting('app.tenant_id', true), ''));

comment on table public."CommunicationConfigurationSet" is 'P2 WP-F: each workspace''s SES configuration sets (TX, MKT): observed state, drift codes and lifecycle. Created and read only; never deleted or changed in AWS by the application.';
