-- Values are normalized by the metadata-aware post-migration task. No numbers are guessed
-- in SQL. Invalid historic values remain visible and are explicitly marked for review.
alter table "Lead" add column if not exists "phoneReviewReason" text;
alter table "WebhookSubscription" add column if not exists "phoneFormat" text not null default 'DASHED'
  check ("phoneFormat" in ('DASHED','E164','DIGITS','NATIONAL','COUNTRY_CODE','COUNTRY_CODE_DIGITS','NATIONAL_DIAL'));
alter table "TenantAppFieldMapping" add column if not exists "phoneFormat" text
  check ("phoneFormat" is null or "phoneFormat" in ('DASHED','E164','DIGITS','NATIONAL','COUNTRY_CODE','COUNTRY_CODE_DIGITS','NATIONAL_DIAL'));
create index if not exists "Lead_phone_review_idx" on "Lead" ("tenantId", id) where "phoneReviewReason" is not null;
create index if not exists "User_phone_digits_idx" on "User" ("tenantId", regexp_replace(phone, '[^0-9]', '', 'g'));
create table if not exists "PhoneNormalizationState" (
  version text primary key, "completedAt" timestamptz not null default now(), stats jsonb not null
);
create table if not exists "PhoneNormalizationBackup" (
  "tableName" text not null, "recordId" text not null, "columnName" text not null,
  "tenantId" text, original text, normalized text, error text,
  "createdAt" timestamptz not null default now(), primary key ("tableName", "recordId", "columnName")
);
-- Internal migration records have no HTTP CRUD surface; also deny access on restricted pools.
alter table "PhoneNormalizationState" enable row level security;
alter table "PhoneNormalizationBackup" enable row level security;
