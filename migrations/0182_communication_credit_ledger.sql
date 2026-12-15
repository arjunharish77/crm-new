-- Communications P2 WP-I (docs/communications-p2/P2_PLAN.md §5 WP-I, §7.5, §8 M2-5; spec §15; audit A01;
-- owner decisions Q9-Q12, LEDGER 2026-12-13): the communications credit ledger. Additive only: new
-- tables, functions, triggers and policies. No existing table, grant or policy changes. No role,
-- password or LOGIN appears here.
--
--   "CommunicationPriceVersion"     platform (or per-workspace) price: currency + integer minor units
--                                   per N credits, effective-dated. Never updated; deleted only while
--                                   unused. No row is seeded: input I3 (prices) is open, and a missing
--                                   price refuses every billable send (PRICE_NOT_CONFIGURED).
--   "CommunicationCreditAccount"    one per workspace: currency, included quota per month (Q10, tenant
--                                   time zone, no carryover), postpaid switch and its hard cap.
--   "CommunicationCreditBucket"     INCLUDED (one per period), PREPAID (one per grant, optional
--                                   expiry), POSTPAID (one per period, the cap). Running totals with a
--                                   CHECK that reserved + captured + expired never exceed granted.
--   "CommunicationCreditReservation" one per send intent (intentRef = the outbox id), with its
--   "CommunicationCreditAllocation"  per-bucket split in the Q10 order.
--   "CommunicationCreditEntry"      the append-only journal: GRANT, RESERVE, CAPTURE, RELEASE, HOLD,
--                                   ADJUST, EXPIRE, SETTLE. Bucket totals must equal the journal sums
--                                   (checked daily by the reconciliation job).
--   "CommunicationCreditReconciliationRun" / "CommunicationCreditMismatch"  daily job output (platform).
--   "CommunicationPlatformUsageDaily"  metered (never billed) platform auth/system mail (Q9).
--
-- Row security. Tenant tables: ENABLED and FORCED, with per-command policies, so the restricted runtime
-- login (no BYPASSRLS) can do exactly what the send path needs inside a workspace and no more:
--   account: SELECT only (only the Super Admin owner path changes it);
--   bucket: SELECT, INSERT of period buckets only (INCLUDED/POSTPAID, granted taken from the account by
--           trigger), UPDATE of running totals only (trigger); no DELETE;
--   reservation, allocation: SELECT, INSERT, UPDATE; no DELETE;
--   entry: SELECT, INSERT of GRANT/RESERVE/CAPTURE/RELEASE/HOLD; ADJUST/EXPIRE/SETTLE only on the owner
--          path. UPDATE/DELETE/TRUNCATE are refused by trigger for everyone (a DELETE cascading from
--          workspace removal is allowed, as 0173) and revoked from every grantee below.
-- The price table is readable by every login for platform rows and the workspace's own rows; no write
-- policy. The platform tables (runs, mismatches, platform usage) have no policy: owner path only.
-- The CRM app login keeps BYPASSRLS until phase F (D5), so its owner-path writes are unaffected.
--
-- Grants follow the restricted-login model: the runner and deploy/vps/sql/harden-db-roles.sql give the
-- app login blanket DML and take UPDATE/DELETE/TRUNCATE back on append-only tables; this file adds
-- "CommunicationCreditEntry" to that list (APPEND_ONLY_TABLES, harden-db-roles.sql, check-db-roles.sql)
-- and also revokes those privileges from every current grantee here, so the state is right even before
-- the next grant refresh.
--
-- Functions are SECURITY INVOKER with a fixed search_path and EXECUTE revoked from PUBLIC (trigger
-- firing needs none), so the B06 callable-definer guard is unaffected. Timeouts as 0165-0179. The
-- runner applies this file in one transaction. Works when run by the non-superuser migration owner (no
-- CREATEROLE, no BYPASSRLS needed). Idempotent: every object is created only if absent or replaced.
set local lock_timeout = '5s';
set local statement_timeout = '60s';

-- ---------------------------------------------------------------------------------------------
-- 1. Price versions.
-- ---------------------------------------------------------------------------------------------
create table if not exists public."CommunicationPriceVersion" (
  "id" text primary key check ("id" ~ '^[A-Za-z0-9_-]{8,64}$'),
  -- null: the platform default; otherwise a price for one workspace (wins over the default).
  "tenantId" text references public."Tenant"(id) on delete cascade,
  "currency" text not null check ("currency" ~ '^[A-Z]{3}$'),
  -- "unitPriceMinor" minor units (paise for INR) buy "unitCredits" credits, e.g. 3500 per 1000.
  "unitPriceMinor" bigint not null check ("unitPriceMinor" between 0 and 1000000000000),
  "unitCredits" integer not null check ("unitCredits" between 1 and 1000000),
  "effectiveFrom" timestamptz not null,
  "label" text check ("label" is null or char_length("label") between 1 and 120),
  "reason" text not null check (char_length(btrim("reason")) between 3 and 1000),
  "createdBy" text not null,
  "createdAt" timestamptz not null default now()
);
create index if not exists "CommunicationPriceVersion_lookup"
  on public."CommunicationPriceVersion" ("tenantId", "currency", "effectiveFrom" desc, "createdAt" desc);

-- ---------------------------------------------------------------------------------------------
-- 2. Accounts.
-- ---------------------------------------------------------------------------------------------
create table if not exists public."CommunicationCreditAccount" (
  "tenantId" text primary key references public."Tenant"(id) on delete cascade,
  "currency" text not null default 'INR' check ("currency" ~ '^[A-Z]{3}$'),
  "includedQuotaPerPeriod" bigint not null default 0 check ("includedQuotaPerPeriod" between 0 and 1000000000),
  "quotaPeriod" text not null default 'MONTH' check ("quotaPeriod" = 'MONTH'),
  "postpaidEnabled" boolean not null default false,
  -- Always present: postpaid is always hard-capped (Q10). 0 = nothing on credit.
  "postpaidCapCredits" bigint not null default 0 check ("postpaidCapCredits" between 0 and 1000000000),
  "updatedBy" text,
  "createdAt" timestamptz not null default now(),
  "updatedAt" timestamptz not null default now()
);

-- ---------------------------------------------------------------------------------------------
-- 3. Buckets.
-- ---------------------------------------------------------------------------------------------
create table if not exists public."CommunicationCreditBucket" (
  "id" text primary key check ("id" ~ '^[A-Za-z0-9_-]{8,64}$'),
  "tenantId" text not null references public."CommunicationCreditAccount"("tenantId") on delete cascade,
  "kind" text not null check ("kind" in ('INCLUDED', 'PREPAID', 'POSTPAID')),
  "periodKey" text check ("periodKey" is null or "periodKey" ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  "periodStart" timestamptz,
  "periodEnd" timestamptz,
  "validFrom" timestamptz not null default now(),
  "expiresAt" timestamptz,
  "grantedCredits" bigint not null check ("grantedCredits" between 0 and 1000000000000),
  "reservedCredits" bigint not null default 0 check ("reservedCredits" >= 0),
  "capturedCredits" bigint not null default 0 check ("capturedCredits" >= 0),
  "expiredCredits" bigint not null default 0 check ("expiredCredits" >= 0),
  -- Prepaid packs only: what the pack costs (receivable until settled), in the account currency.
  "amountMinor" bigint check ("amountMinor" is null or "amountMinor" between 0 and 1000000000000),
  "currency" text check ("currency" is null or "currency" ~ '^[A-Z]{3}$'),
  "reference" text check ("reference" is null or char_length("reference") <= 200),
  "createdBy" text,
  "createdAt" timestamptz not null default now(),
  "updatedAt" timestamptz not null default now(),
  -- No negative balance: the database itself refuses an overspend.
  constraint "CommunicationCreditBucket_no_overspend" check ("reservedCredits" + "capturedCredits" + "expiredCredits" <= "grantedCredits"),
  constraint "CommunicationCreditBucket_period_shape" check (
    case when "kind" in ('INCLUDED', 'POSTPAID')
      then "periodKey" is not null and "periodStart" is not null and "periodEnd" is not null and "periodEnd" > "periodStart"
           and "expiresAt" is null and "amountMinor" is null and "currency" is null
      else "periodKey" is null and "periodStart" is null and "periodEnd" is null
    end),
  constraint "CommunicationCreditBucket_money_shape" check (("amountMinor" is null) = ("currency" is null)),
  constraint "CommunicationCreditBucket_expiry_after_start" check ("expiresAt" is null or "expiresAt" > "validFrom"),
  constraint "CommunicationCreditBucket_tenant_id_key" unique ("tenantId", "id")
);
create unique index if not exists "CommunicationCreditBucket_one_per_period"
  on public."CommunicationCreditBucket" ("tenantId", "kind", "periodKey") where "kind" in ('INCLUDED', 'POSTPAID');
create index if not exists "CommunicationCreditBucket_prepaid"
  on public."CommunicationCreditBucket" ("tenantId", "expiresAt", "createdAt") where "kind" = 'PREPAID';

-- ---------------------------------------------------------------------------------------------
-- 4. Reservations and their per-bucket allocations.
-- ---------------------------------------------------------------------------------------------
create table if not exists public."CommunicationCreditReservation" (
  "id" text primary key check ("id" ~ '^[A-Za-z0-9_-]{8,64}$'),
  "tenantId" text not null references public."CommunicationCreditAccount"("tenantId") on delete cascade,
  "intentRef" text not null check ("intentRef" ~ '^[A-Za-z0-9._:-]{1,128}$'),
  "category" text not null check ("category" in ('TRANSACTIONAL', 'BUSINESS_COMMUNICATION', 'MARKETING')),
  "isTest" boolean not null default false,
  "priceVersionId" text not null references public."CommunicationPriceVersion"(id),
  "requestedCredits" bigint not null check ("requestedCredits" between 1 and 1000000),
  "capturedCredits" bigint not null default 0 check ("capturedCredits" >= 0),
  "releasedCredits" bigint not null default 0 check ("releasedCredits" >= 0),
  "state" text not null default 'RESERVED' check ("state" in ('RESERVED', 'HELD', 'CAPTURED', 'RELEASED')),
  "heldAt" timestamptz,
  "finalizedAt" timestamptz,
  "createdAt" timestamptz not null default now(),
  "updatedAt" timestamptz not null default now(),
  constraint "CommunicationCreditReservation_totals" check ("capturedCredits" + "releasedCredits" <= "requestedCredits"),
  constraint "CommunicationCreditReservation_final_shape" check (
    case "state"
      when 'CAPTURED' then "capturedCredits" > 0 and "capturedCredits" + "releasedCredits" = "requestedCredits" and "finalizedAt" is not null
      when 'RELEASED' then "capturedCredits" = 0 and "releasedCredits" = "requestedCredits" and "finalizedAt" is not null
      when 'HELD' then "capturedCredits" = 0 and "releasedCredits" = 0 and "heldAt" is not null and "finalizedAt" is null
      else "capturedCredits" = 0 and "releasedCredits" = 0 and "finalizedAt" is null
    end),
  constraint "CommunicationCreditReservation_intent_key" unique ("tenantId", "intentRef"),
  constraint "CommunicationCreditReservation_tenant_id_key" unique ("tenantId", "id")
);
create index if not exists "CommunicationCreditReservation_open"
  on public."CommunicationCreditReservation" ("state", "createdAt") where "state" in ('RESERVED', 'HELD');

create table if not exists public."CommunicationCreditAllocation" (
  "tenantId" text not null,
  "reservationId" text not null,
  "bucketId" text not null,
  "position" smallint not null check ("position" between 0 and 1000),
  "credits" bigint not null check ("credits" > 0),
  "capturedCredits" bigint not null default 0 check ("capturedCredits" >= 0),
  "releasedCredits" bigint not null default 0 check ("releasedCredits" >= 0),
  primary key ("reservationId", "bucketId"),
  constraint "CommunicationCreditAllocation_totals" check ("capturedCredits" + "releasedCredits" <= "credits"),
  constraint "CommunicationCreditAllocation_reservation_fk" foreign key ("tenantId", "reservationId")
    references public."CommunicationCreditReservation" ("tenantId", "id") on delete cascade,
  constraint "CommunicationCreditAllocation_bucket_fk" foreign key ("tenantId", "bucketId")
    references public."CommunicationCreditBucket" ("tenantId", "id") on delete cascade
);
create index if not exists "CommunicationCreditAllocation_bucket" on public."CommunicationCreditAllocation" ("bucketId");

-- ---------------------------------------------------------------------------------------------
-- 5. The append-only journal.
-- ---------------------------------------------------------------------------------------------
create table if not exists public."CommunicationCreditEntry" (
  "id" text primary key check ("id" ~ '^[A-Za-z0-9_-]{8,64}$'),
  "tenantId" text not null references public."CommunicationCreditAccount"("tenantId") on delete cascade,
  "entryType" text not null check ("entryType" in ('GRANT', 'RESERVE', 'CAPTURE', 'RELEASE', 'HOLD', 'ADJUST', 'EXPIRE', 'SETTLE')),
  "bucketId" text,
  "reservationId" text,
  "intentRef" text check ("intentRef" is null or "intentRef" ~ '^[A-Za-z0-9._:-]{1,128}$'),
  -- Signed only for ADJUST; every other type stores a non-negative amount (sums: see the reconciler).
  "credits" bigint not null check ("credits" between -1000000000000 and 1000000000000),
  "amountMinor" bigint check ("amountMinor" is null or "amountMinor" between 0 and 1000000000000),
  "currency" text check ("currency" is null or "currency" ~ '^[A-Z]{3}$'),
  "priceVersionId" text references public."CommunicationPriceVersion"(id),
  "settlementKind" text check ("settlementKind" is null or "settlementKind" in ('PREPAID', 'POSTPAID', 'OTHER')),
  "reference" text check ("reference" is null or char_length("reference") <= 200),
  "reason" text check ("reason" is null or char_length("reason") <= 1000),
  "actorType" text not null check ("actorType" in ('PLATFORM_ADMIN', 'SYSTEM', 'SEND_PATH')),
  "actorUserId" text check ("actorUserId" is null or char_length("actorUserId") <= 64),
  "idempotencyKey" text not null check ("idempotencyKey" ~ '^[A-Za-z0-9._:-]{8,200}$'),
  "createdAt" timestamptz not null default clock_timestamp(),
  "dbRole" text not null default current_user,
  constraint "CommunicationCreditEntry_idempotency_key" unique ("tenantId", "idempotencyKey"),
  constraint "CommunicationCreditEntry_bucket_fk" foreign key ("tenantId", "bucketId")
    references public."CommunicationCreditBucket" ("tenantId", "id") on delete cascade,
  constraint "CommunicationCreditEntry_reservation_fk" foreign key ("tenantId", "reservationId")
    references public."CommunicationCreditReservation" ("tenantId", "id") on delete cascade,
  constraint "CommunicationCreditEntry_money_shape" check (("amountMinor" is null) = ("currency" is null)),
  constraint "CommunicationCreditEntry_type_shape" check (
    case "entryType"
      when 'GRANT' then "credits" > 0 and "bucketId" is not null and "reservationId" is null
      when 'RESERVE' then "credits" > 0 and "bucketId" is not null and "reservationId" is not null and "priceVersionId" is not null
      when 'CAPTURE' then "credits" > 0 and "bucketId" is not null and "reservationId" is not null and "priceVersionId" is not null
      when 'RELEASE' then "credits" > 0 and "bucketId" is not null and "reservationId" is not null
      when 'HOLD' then "credits" >= 0 and "bucketId" is not null and "reservationId" is not null
      when 'ADJUST' then "credits" <> 0 and "bucketId" is not null and "reservationId" is null and "reason" is not null and "actorType" = 'PLATFORM_ADMIN'
      when 'EXPIRE' then "credits" > 0 and "bucketId" is not null and "reservationId" is null
      when 'SETTLE' then "credits" = 0 and "amountMinor" > 0 and "settlementKind" is not null and "reason" is not null and "actorType" = 'PLATFORM_ADMIN'
    end)
);
create index if not exists "CommunicationCreditEntry_tenant_created"
  on public."CommunicationCreditEntry" ("tenantId", "createdAt" desc, "id" desc);
create index if not exists "CommunicationCreditEntry_bucket" on public."CommunicationCreditEntry" ("bucketId") where "bucketId" is not null;
create index if not exists "CommunicationCreditEntry_reservation" on public."CommunicationCreditEntry" ("reservationId") where "reservationId" is not null;
create index if not exists "CommunicationCreditEntry_price" on public."CommunicationCreditEntry" ("priceVersionId") where "priceVersionId" is not null;

-- ---------------------------------------------------------------------------------------------
-- 6. Reconciliation output and platform metering (platform scope).
-- ---------------------------------------------------------------------------------------------
create table if not exists public."CommunicationCreditReconciliationRun" (
  "id" text primary key check ("id" ~ '^[A-Za-z0-9_-]{8,64}$'),
  "runDay" date not null,
  "trigger" text not null check ("trigger" in ('SCHEDULED', 'MANUAL')),
  "status" text not null default 'RUNNING' check ("status" in ('RUNNING', 'SUCCEEDED', 'FAILED')),
  "startedAt" timestamptz not null default now(),
  "finishedAt" timestamptz,
  "checkedBuckets" integer not null default 0 check ("checkedBuckets" >= 0),
  "checkedReservations" integer not null default 0 check ("checkedReservations" >= 0),
  "checkedAttempts" integer not null default 0 check ("checkedAttempts" >= 0),
  "attemptChecks" text not null default 'NOT_RUN' check ("attemptChecks" in ('NOT_RUN', 'RAN', 'UNAVAILABLE')),
  "expiredBuckets" integer not null default 0 check ("expiredBuckets" >= 0),
  "mismatchCount" integer not null default 0 check ("mismatchCount" >= 0),
  "errorCode" text check ("errorCode" is null or "errorCode" ~ '^[A-Z][A-Z0-9_]{0,63}$')
);
-- One scheduled run per platform day (the job ticks hourly and skips a day already done).
create unique index if not exists "CommunicationCreditReconciliationRun_day"
  on public."CommunicationCreditReconciliationRun" ("runDay") where "trigger" = 'SCHEDULED';
create index if not exists "CommunicationCreditReconciliationRun_started"
  on public."CommunicationCreditReconciliationRun" ("startedAt" desc);

create table if not exists public."CommunicationCreditMismatch" (
  "id" text primary key check ("id" ~ '^[A-Za-z0-9_-]{8,64}$'),
  "runId" text not null references public."CommunicationCreditReconciliationRun"(id) on delete cascade,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "kind" text not null check ("kind" in (
    'BUCKET_TOTAL_MISMATCH', 'RESERVATION_TOTAL_MISMATCH', 'CAPTURE_WITHOUT_ACCEPTANCE', 'ACCEPTED_WITHOUT_CAPTURE',
    'RELEASED_BUT_ACCEPTED', 'STALE_RESERVATION', 'AGED_HOLD')),
  "bucketId" text,
  "reservationId" text,
  "intentRef" text,
  "expected" jsonb check ("expected" is null or pg_column_size("expected") <= 4096),
  "actual" jsonb check ("actual" is null or pg_column_size("actual") <= 4096),
  "detectedAt" timestamptz not null default now()
);
create index if not exists "CommunicationCreditMismatch_run" on public."CommunicationCreditMismatch" ("runId");
create index if not exists "CommunicationCreditMismatch_tenant" on public."CommunicationCreditMismatch" ("tenantId", "detectedAt" desc);

-- A rollup, recomputed for recent days by the daily job: counted, never billed (Q9).
create table if not exists public."CommunicationPlatformUsageDaily" (
  "day" date not null,
  "category" text not null check ("category" in ('AUTHENTICATION', 'SYSTEM')),
  "purpose" text not null check ("purpose" ~ '^[A-Z][A-Z0-9_]{1,63}$'),
  "route" text not null check ("route" in ('SMTP', 'SES')),
  -- Attribution only ('' = no workspace, e.g. a platform admin).
  "attributedTenantId" text not null default '' check (char_length("attributedTenantId") <= 64),
  "acceptedRecipients" integer not null check ("acceptedRecipients" >= 0),
  "billable" boolean not null default false check ("billable" = false),
  "computedAt" timestamptz not null default now(),
  primary key ("day", "category", "purpose", "route", "attributedTenantId")
);

-- ---------------------------------------------------------------------------------------------
-- 7. Triggers.
-- ---------------------------------------------------------------------------------------------
-- Price versions: never updated (a new version is created instead); deleted only while no reservation
-- or journal entry uses them (or when the workspace itself is removed).
create or replace function public.comm_credit_price_guard() returns trigger
language plpgsql security invoker set search_path = pg_catalog, public, pg_temp as $$
begin
  if tg_op = 'UPDATE' then
    raise exception 'PRICE_VERSION_IMMUTABLE: create a new price version instead' using errcode = '42501';
  end if;
  if pg_catalog.pg_trigger_depth() > 1 then
    return old;
  end if;
  if exists (select 1 from public."CommunicationCreditReservation" r where r."priceVersionId" = old.id)
     or exists (select 1 from public."CommunicationCreditEntry" e where e."priceVersionId" = old.id) then
    raise exception 'PRICE_VERSION_IMMUTABLE: this price version has been used' using errcode = '42501';
  end if;
  return old;
end $$;

-- Buckets: period buckets always take their size from the account (so a restricted login can open the
-- month's bucket but never choose its size); only the owner path may create prepaid grants or change a
-- bucket's identity, size, expiry or price. Everyone may move the running totals (checked by CHECK).
create or replace function public.comm_credit_bucket_guard() returns trigger
language plpgsql security invoker set search_path = pg_catalog, public, pg_temp as $$
declare
  acct record;
  -- True for the owner path (superuser or BYPASSRLS login, i.e. today's app login); false for the
  -- restricted runtime login. Role attributes, not a session setting, so it can't be spoofed.
  privileged boolean := coalesce((select r.rolsuper or r.rolbypassrls from pg_catalog.pg_roles r where r.rolname = current_user), false);
begin
  if tg_op = 'INSERT' then
    if new."kind" in ('INCLUDED', 'POSTPAID') then
      select a."includedQuotaPerPeriod", a."postpaidCapCredits", a."postpaidEnabled" into acct
        from public."CommunicationCreditAccount" a where a."tenantId" = new."tenantId";
      if not found then
        raise exception 'CREDIT_ACCOUNT_MISSING' using errcode = '23503';
      end if;
      if new."kind" = 'INCLUDED' then
        new."grantedCredits" := acct."includedQuotaPerPeriod";
      else
        new."grantedCredits" := case when acct."postpaidEnabled" then acct."postpaidCapCredits" else 0 end;
      end if;
    elsif not privileged then
      raise exception 'CREDIT_BUCKET_OWNER_PATH_ONLY: prepaid grants are created by a platform admin' using errcode = '42501';
    end if;
    new."reservedCredits" := case when privileged then new."reservedCredits" else 0 end;
    new."capturedCredits" := case when privileged then new."capturedCredits" else 0 end;
    new."expiredCredits" := case when privileged then new."expiredCredits" else 0 end;
    return new;
  end if;
  -- UPDATE
  if (new."id", new."tenantId", new."kind", new."periodKey", new."periodStart", new."periodEnd", new."validFrom", new."createdAt")
     is distinct from (old."id", old."tenantId", old."kind", old."periodKey", old."periodStart", old."periodEnd", old."validFrom", old."createdAt") then
    raise exception 'CREDIT_BUCKET_IDENTITY_IMMUTABLE' using errcode = '42501';
  end if;
  if not privileged
     and (new."grantedCredits", new."expiresAt", new."amountMinor", new."currency", new."reference", new."expiredCredits")
         is distinct from (old."grantedCredits", old."expiresAt", old."amountMinor", old."currency", old."reference", old."expiredCredits") then
    raise exception 'CREDIT_BUCKET_OWNER_PATH_ONLY: only a platform admin changes a bucket''s size or expiry' using errcode = '42501';
  end if;
  new."updatedAt" := now();
  return new;
end $$;

-- Journal: the database clock and role on every insert; rows never change.
create or replace function public.comm_credit_entry_stamp() returns trigger
language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
begin
  new."createdAt" := clock_timestamp();
  new."dbRole" := current_user;
  return new;
end $$;

create or replace function public.comm_credit_entry_append_only() returns trigger
language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
begin
  -- Allowed only when cascading from removing the workspace (fired from the foreign key's trigger).
  if tg_op = 'DELETE' and pg_catalog.pg_trigger_depth() > 1 then
    return old;
  end if;
  raise exception 'COMM_CREDIT_APPEND_ONLY: credit ledger entries cannot be changed or removed (%)', tg_op
    using errcode = '42501';
end $$;

revoke all on function public.comm_credit_price_guard() from public;
revoke all on function public.comm_credit_bucket_guard() from public;
revoke all on function public.comm_credit_entry_stamp() from public;
revoke all on function public.comm_credit_entry_append_only() from public;

drop trigger if exists comm_credit_price_guard on public."CommunicationPriceVersion";
create trigger comm_credit_price_guard before update or delete on public."CommunicationPriceVersion"
  for each row execute function public.comm_credit_price_guard();
alter table public."CommunicationPriceVersion" enable always trigger comm_credit_price_guard;

drop trigger if exists comm_credit_bucket_guard on public."CommunicationCreditBucket";
create trigger comm_credit_bucket_guard before insert or update on public."CommunicationCreditBucket"
  for each row execute function public.comm_credit_bucket_guard();
alter table public."CommunicationCreditBucket" enable always trigger comm_credit_bucket_guard;

drop trigger if exists comm_credit_entry_stamp on public."CommunicationCreditEntry";
create trigger comm_credit_entry_stamp before insert on public."CommunicationCreditEntry"
  for each row execute function public.comm_credit_entry_stamp();
drop trigger if exists comm_credit_entry_no_change on public."CommunicationCreditEntry";
create trigger comm_credit_entry_no_change before update or delete on public."CommunicationCreditEntry"
  for each row execute function public.comm_credit_entry_append_only();
drop trigger if exists comm_credit_entry_no_truncate on public."CommunicationCreditEntry";
create trigger comm_credit_entry_no_truncate before truncate on public."CommunicationCreditEntry"
  for each statement execute function public.comm_credit_entry_append_only();
alter table public."CommunicationCreditEntry" enable always trigger comm_credit_entry_stamp;
alter table public."CommunicationCreditEntry" enable always trigger comm_credit_entry_no_change;
alter table public."CommunicationCreditEntry" enable always trigger comm_credit_entry_no_truncate;

-- ---------------------------------------------------------------------------------------------
-- 8. Row security.
-- ---------------------------------------------------------------------------------------------
do $$
declare
  t text;
  scope constant text := '"tenantId" = nullif(current_setting(''app.tenant_id'', true), '''')';
begin
  foreach t in array array['CommunicationCreditAccount', 'CommunicationCreditBucket', 'CommunicationCreditReservation',
                           'CommunicationCreditAllocation', 'CommunicationCreditEntry'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('alter table public.%I force row level security', t);
    execute format('drop policy if exists tenant_select on public.%I', t);
    execute format('create policy tenant_select on public.%I for select using (%s)', t, scope);
  end loop;
  -- Buckets: the month's INCLUDED/POSTPAID bucket may be opened by the send path; prepaid grants only
  -- by the owner path (the trigger refuses them too).
  execute 'drop policy if exists tenant_insert_period on public."CommunicationCreditBucket"';
  execute format('create policy tenant_insert_period on public."CommunicationCreditBucket" for insert with check (%s and "kind" in (''INCLUDED'', ''POSTPAID''))', scope);
  execute 'drop policy if exists tenant_update on public."CommunicationCreditBucket"';
  execute format('create policy tenant_update on public."CommunicationCreditBucket" for update using (%s) with check (%s)', scope, scope);
  foreach t in array array['CommunicationCreditReservation', 'CommunicationCreditAllocation'] loop
    execute format('drop policy if exists tenant_insert on public.%I', t);
    execute format('create policy tenant_insert on public.%I for insert with check (%s)', t, scope);
    execute format('drop policy if exists tenant_update on public.%I', t);
    execute format('create policy tenant_update on public.%I for update using (%s) with check (%s)', t, scope, scope);
  end loop;
  execute 'drop policy if exists tenant_insert_send_path on public."CommunicationCreditEntry"';
  execute format('create policy tenant_insert_send_path on public."CommunicationCreditEntry" for insert with check (%s and "entryType" in (''GRANT'', ''RESERVE'', ''CAPTURE'', ''RELEASE'', ''HOLD'') and "actorType" = ''SEND_PATH'')', scope);
end $$;

alter table public."CommunicationPriceVersion" enable row level security;
drop policy if exists price_read on public."CommunicationPriceVersion";
create policy price_read on public."CommunicationPriceVersion" for select
  using ("tenantId" is null or "tenantId" = nullif(current_setting('app.tenant_id', true), ''));

-- Platform tables: no policy, so only the owner path (and BYPASSRLS logins) can read or write them.
alter table public."CommunicationCreditReconciliationRun" enable row level security;
alter table public."CommunicationCreditMismatch" enable row level security;
alter table public."CommunicationPlatformUsageDaily" enable row level security;

-- ---------------------------------------------------------------------------------------------
-- 9. Explicit grants: the journal is insert + select for everyone but its owner.
-- ---------------------------------------------------------------------------------------------
do $$
declare
  r record;
begin
  revoke update, delete, truncate on public."CommunicationCreditEntry" from public;
  for r in
    select distinct g.grantee
      from information_schema.role_table_grants g
     where g.table_schema = 'public' and g.table_name = 'CommunicationCreditEntry'
       and g.privilege_type in ('UPDATE', 'DELETE', 'TRUNCATE') and g.grantee not in ('PUBLIC', current_user::text)
  loop
    execute format('revoke update, delete, truncate on public."CommunicationCreditEntry" from %I', r.grantee);
  end loop;
end $$;

comment on table public."CommunicationCreditEntry" is 'P2 WP-I append-only communications credit journal (GRANT, RESERVE, CAPTURE, RELEASE, HOLD, ADJUST, EXPIRE, SETTLE). Corrections are new entries.';
comment on table public."CommunicationPriceVersion" is 'P2 WP-I effective-dated price versions (currency + integer minor units per N credits). Immutable; none seeded (input I3 open: billable sends refuse with PRICE_NOT_CONFIGURED).';
comment on table public."CommunicationPlatformUsageDaily" is 'P2 WP-I metered platform authentication/system mail (never billed).';
