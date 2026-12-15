-- Communications P2/P3 review fixes (docs/communications-p2/reports/P2-P3-REVIEW-FIXES-REPORT.md,
-- review findings M-1 and I-3): two nullable columns on the tenant outbox.
--
--   "CommunicationOutbox"."payloadHandedOutAt"  timestamptz, nullable (no default: no table rewrite).
--        Set (database clock) when the payload operation hands the sealed WP-K snapshot of a
--        COMM_SERVICE row to the claim that holds it; cleared when the row is claimed again. The
--        release operation refuses (PAYLOAD_CONSUMED, lease kept) while it is set, as for platform
--        claims (review M-10): a sender that fetched the content can no longer hand the claim back and
--        let a new claim send a second copy. LEGACY rows never set it.
--
--   "CommunicationOutbox"."notBefore"  timestamptz, nullable (no default).
--        Review I-3: the "not before" a system producer asked for (the routed legacy path's scheduledAt:
--        legacy drip steps, delayed fallbacks). The send intent writes nextAttemptAt = notBefore, so the
--        claim discovery waits for it, and expiresAt = notBefore + TTL. The daily credit reconciliation
--        counts a RESERVED reservation as stale from this time, not from its creation. Null = send now.
--
-- Grants: none needed (table-level grants on "CommunicationOutbox" cover the new column; row security
-- unchanged). Timeouts as 0165-0203. The runner applies this file in one transaction. Works when run
-- by the non-superuser migration owner (no CREATEROLE, no BYPASSRLS). Idempotent. Release order: this
-- migration before the CRM image that reads the columns (comm-rows.ts TENANT_COLUMNS, comm-send-intent.ts).
set local lock_timeout = '5s';
set local statement_timeout = '60s';

alter table public."CommunicationOutbox" add column if not exists "payloadHandedOutAt" timestamptz;
alter table public."CommunicationOutbox" add column if not exists "notBefore" timestamptz;

do $$
begin
  if not exists (select 1 from pg_constraint where conrelid = 'public."CommunicationOutbox"'::regclass and conname = 'CommunicationOutbox_payload_handed_out_check') then
    alter table public."CommunicationOutbox" add constraint "CommunicationOutbox_payload_handed_out_check"
      check ("payloadHandedOutAt" is null or dispatcher = 'COMM_SERVICE') not valid;
    alter table public."CommunicationOutbox" validate constraint "CommunicationOutbox_payload_handed_out_check";
  end if;
  if not exists (select 1 from pg_constraint where conrelid = 'public."CommunicationOutbox"'::regclass and conname = 'CommunicationOutbox_not_before_check') then
    alter table public."CommunicationOutbox" add constraint "CommunicationOutbox_not_before_check"
      check ("notBefore" is null or (dispatcher = 'COMM_SERVICE' and "expiresAt" is not null and "expiresAt" > "notBefore")) not valid;
    alter table public."CommunicationOutbox" validate constraint "CommunicationOutbox_not_before_check";
  end if;
end
$$;

comment on column public."CommunicationOutbox"."notBefore" is 'Review I-3: a system producer''s requested send time (COMM_SERVICE rows; nextAttemptAt starts here, expiresAt = notBefore + TTL). Null = send now.';
comment on column public."CommunicationOutbox"."payloadHandedOutAt" is 'Review M-1: when the payload operation handed this COMM_SERVICE row''s sealed snapshot to its current claim (release refused while set). Null otherwise.';
