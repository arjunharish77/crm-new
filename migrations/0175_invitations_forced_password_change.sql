-- Communications P1 WP-10 (docs/communications-p1/p1-4-auth-system-templates.md P1-4.4, plan
-- migration M-E; LEDGER Q6 = (a); P1_PLAN amendment, owner decision 2). Additive only. The previously
-- deployed CRM image keeps working: every new column is nullable or has a constant default
-- (metadata-only on PostgreSQL 11+), and no existing column, constraint or policy changes.
--
-- 1. Invitation tokens: a purpose column on "PasswordResetToken" (the plan's choice in P1-4.4), not a
--    separate table. An invitation is "a single-use set-password link" (Q6), so it reuses the reset
--    token rules exactly: 32 random bytes, only the SHA-256 hash stored, one-time consumption under the
--    User row lock, sibling links invalidated when a password is set, the same tenant RLS policy
--    (0103), the same grants. Existing rows become 'RESET' through the default. A separate table would
--    have duplicated the consumption path and its race handling.
--    - "invalidatedReason"/"invalidatedBy": why a link was ended without being used. A resend ends
--      the previous invitation ('SUPERSEDED'), an admin can revoke it ('REVOKED'). "usedAt" is set in
--      both cases too, so every existing validity check ("usedAt" is null and "expiresAt" > now())
--      refuses such a link without any change to it.
--    - "deliveryStatus": what happened to the invitation email (NOT_SENT while sending is switched
--      off, QUEUED on the communications intent path, SENT/FAILED on the SMTP path). Never the link.
--    - At most one live (unused) invitation per user: a unique partial index, so two concurrent
--      resends cannot leave two working links.
-- 2. Forced password change (owner decision 2): "User"."mustChangePassword", default false. Existing
--    rows are false, so nobody is forced because the feature shipped; only an administrator-set
--    temporary password created after this release sets it. "mustChangePasswordSetAt" lets admins see
--    since when a change is pending.
--
-- No role, grant, policy or function is created: the columns inherit the table grants, so the
-- migration runs unchanged as a non-superuser migration owner. Timeouts as 0165-0172.
set local lock_timeout = '5s';
set local statement_timeout = '60s';

alter table public."PasswordResetToken"
  add column if not exists purpose text not null default 'RESET',
  add column if not exists "invalidatedReason" text,
  add column if not exists "invalidatedBy" text,
  add column if not exists "deliveryStatus" text;

do $$
begin
  if not exists (select 1 from pg_constraint where conrelid = 'public."PasswordResetToken"'::regclass and conname = 'PasswordResetToken_purpose_check') then
    alter table public."PasswordResetToken" add constraint "PasswordResetToken_purpose_check" check (
      purpose in ('RESET', 'INVITE')
      and ("invalidatedReason" is null or "invalidatedReason" in ('SUPERSEDED', 'REVOKED'))
      -- An ended link is always also marked used, so the existing validity checks refuse it.
      and ("invalidatedReason" is null or "usedAt" is not null)
      and ("invalidatedBy" is null or char_length("invalidatedBy") <= 64)
      and ("deliveryStatus" is null or ("deliveryStatus" in ('NOT_SENT', 'QUEUED', 'SENT', 'FAILED') and purpose = 'INVITE'))
    );
  end if;
end $$;

create unique index if not exists "PasswordResetToken_live_invite_key"
  on public."PasswordResetToken" ("userId") where purpose = 'INVITE' and "usedAt" is null;
create index if not exists "PasswordResetToken_invite_user_idx"
  on public."PasswordResetToken" ("tenantId", "userId", "createdAt" desc) where purpose = 'INVITE';

alter table public."User"
  add column if not exists "mustChangePassword" boolean not null default false,
  add column if not exists "mustChangePasswordSetAt" timestamptz;
