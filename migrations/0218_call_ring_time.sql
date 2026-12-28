-- How long a call rang before it was answered or given up, in seconds, beside its duration
-- (docs/crm/modules/telephony.md, 28 Dec 2026). Empty means the phone system didn't say.
--
-- One new column without a default, so no existing row is rewritten. An older image ignores it.
--
-- Idempotent. One transaction (the runner's).
set local lock_timeout = '5s';
set local statement_timeout = '60s';

alter table public."TelephonyCallLog" add column if not exists "ringSeconds" integer;
