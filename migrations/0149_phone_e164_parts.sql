-- Phase A, A9-2 (owner decisions 1-2, 2026-12-03): phones are stored as E.164; the calling code
-- (digits, "91") and the national significant number ("9876543210") are stored beside the phone
-- of a lead and a user, for exports only. The app writes all three together (phoneColumns());
-- values are filled by scripts/normalize-phone-data.js (version 0149-phone-v2) after migrations.
alter table "Lead" add column if not exists "phoneCountryCode" text, add column if not exists "phoneNational" text;
alter table "User" add column if not exists "phoneCountryCode" text, add column if not exists "phoneNational" text;

-- Parts are either both absent or both present and exactly match the phone (the is-not-null guards
-- matter: a NULL check result is accepted by Postgres). A write that changes the phone but not its
-- parts fails instead of exporting stale parts. The runner applies this file in one transaction, so
-- the table lock is held through VALIDATE; deploy 1 runs in a maintenance window and the scan is
-- cheap because every part is still NULL here (the data task fills them afterwards).
alter table "Lead" drop constraint if exists "Lead_phone_parts_consistent";
alter table "Lead" add constraint "Lead_phone_parts_consistent" check (
  ("phoneCountryCode" is null and "phoneNational" is null)
  or ("phoneCountryCode" is not null and "phoneNational" is not null and phone is not null and phone = '+' || "phoneCountryCode" || "phoneNational" and "phoneCountryCode" ~ '^[1-9][0-9]{0,2}$' and "phoneNational" ~ '^[0-9]{2,17}$')
) not valid;
alter table "Lead" validate constraint "Lead_phone_parts_consistent";
alter table "User" drop constraint if exists "User_phone_parts_consistent";
alter table "User" add constraint "User_phone_parts_consistent" check (
  ("phoneCountryCode" is null and "phoneNational" is null)
  or ("phoneCountryCode" is not null and "phoneNational" is not null and phone is not null and phone = '+' || "phoneCountryCode" || "phoneNational" and "phoneCountryCode" ~ '^[1-9][0-9]{0,2}$' and "phoneNational" ~ '^[0-9]{2,17}$')
) not valid;
alter table "User" validate constraint "User_phone_parts_consistent";

-- Each normalisation version keeps its own before/after row.
alter table "PhoneNormalizationBackup" add column if not exists version text not null default '0148-phone-v1';
alter table "PhoneNormalizationBackup" drop constraint if exists "PhoneNormalizationBackup_pkey";
alter table "PhoneNormalizationBackup" add primary key ("tableName", "recordId", "columnName", version);

-- Machine-facing default is the stored form (owner A9 decision 1). 0148 and 0149 ship in the same
-- deploy (deploy 1) and production is at 0147, so no explicit DASHED choice exists there; every
-- existing row still has 0148's default.
alter table "WebhookSubscription" alter column "phoneFormat" set default 'E164';
update "WebhookSubscription" set "phoneFormat" = 'E164' where "phoneFormat" = 'DASHED';

-- The Users export (and the already-accepted audit-log export) need their module names allowed;
-- 0017's check lists only the original eight.
alter table "ExportRequest" drop constraint if exists "ExportRequest_moduleName_check";
alter table "ExportRequest" add constraint "ExportRequest_moduleName_check" check ("moduleName" in ('LEADS', 'OPPORTUNITIES', 'ACTIVITIES', 'TASKS', 'PARTNERS', 'PAYOUTS', 'REPORTS', 'FORMS', 'AUDIT_LOGS', 'USERS'));
