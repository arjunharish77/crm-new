-- Communications P1 WP-12A (docs/communications-p1/p1-4-auth-system-templates.md P1-4.4 with the
-- WP-5 producer; report docs/communications-p1/reports/WP-12A-PRODUCER-REPORT.md). Additive only:
-- three row-security policies on public."PlatformMessageIntent". No table, column, constraint, index,
-- role, grant or function changes.
--
-- Why: an invitation email is created inside the inviting admin's restricted tenant transaction (the
-- user, its INVITE token, the audit row and the intent must commit together or not at all). 0171 left
-- "PlatformMessageIntent" with row security and no policy, so under ENFORCE_TENANT_RLS the restricted
-- tenant runtime role (NOBYPASSRLS, DML grants on every public table) could not write the intent.
--
-- What the restricted tenant role gains, and nothing else:
--   * INSERT of an AUTH_INVITE intent only, for the CURRENT tenant (app.tenant_id), in a freshly
--     created state (QUEUED or SUPPRESSED, no claim, no attempt, no acceptance, no event), whose
--     idempotency key names a live, unused INVITE token of the same user in the same tenant that does
--     not expire before the intent, and whose recipient is that user's own saved email address.
--   * SELECT of AUTH_INVITE intents of the current tenant only (PostgreSQL applies the SELECT policy
--     to INSERT ... ON CONFLICT ... RETURNING and to UPDATE ... WHERE). Never another tenant's rows,
--     never reset links, security notices or platform accounts' intents (purpose or null tenant).
--   * UPDATE of a still-QUEUED AUTH_INVITE intent of the current tenant, and only into CANCELLED with
--     the sealed payload cleared (resend/revoke of an invitation). A SENDING row (already claimed by
--     the communications service) is not matched; any row the role can change ends dead.
--   * No DELETE (no policy).
-- Route choice, platform suppression and idempotency reads stay on the CRM owner path (platform
-- tables the tenant role cannot read), and the claim operation rechecks route, canary, suppression and
-- expiry before anything is sent (comm-claims.ts), so a value the tenant role writes can never make
-- an email leave without those checks. The sealed payload is ciphertext under the CRM's secret keys.
--
-- Rejected alternatives: a SECURITY DEFINER insert function. A callable public-schema definer is
-- refused by the restricted runtime guard by design (B06, src/lib/db/runtime-role.ts, "no
-- allowlist"), and one placed in another schema "would only move the risk" (B21 design §6.2, the same
-- question for "PlatformAuditLog", answered with an INSERT policy). This follows that precedent.
--
-- Policies apply to PUBLIC like the tenant policies of 0103 and the insert policy of 0169: the owner
-- path and BYPASSRLS logins ignore them; the communications service role has no right on this table.
-- Idempotent (drop policy if exists + create policy); runs as a non-superuser migration owner (the
-- table owner may create policies on it). Timeouts as 0165-0177.
set local lock_timeout = '5s';
set local statement_timeout = '60s';

drop policy if exists platform_intent_tenant_invite_select on public."PlatformMessageIntent";
create policy platform_intent_tenant_invite_select on public."PlatformMessageIntent" for select
  using (
    purpose = 'AUTH_INVITE'
    and "subjectTenantId" = nullif(current_setting('app.tenant_id', true), '')
  );

drop policy if exists platform_intent_tenant_invite_insert on public."PlatformMessageIntent";
create policy platform_intent_tenant_invite_insert on public."PlatformMessageIntent" for insert
  with check (
    purpose = 'AUTH_INVITE'
    and category = 'AUTHENTICATION'
    and "subjectTenantId" = nullif(current_setting('app.tenant_id', true), '')
    and status in ('QUEUED', 'SUPPRESSED')
    and attempts = 0
    and "claimId" is null
    and "claimGeneration" = 0
    and "leaseExpiresAt" is null
    and "payloadConsumedAt" is null
    and "providerMessageId" is null
    and "acceptedAt" is null
    and "latestEventAt" is null
    and "latestEventType" is null
    and "deliveryState" = 'NONE'
    and "needsManualDecision" = false
    -- The intent belongs to a live invitation of this user in this workspace (key "invite:<token id>",
    -- user-onboarding.ts) and never outlives it.
    and exists (
      select 1 from public."PasswordResetToken" t
      where t.id = substr("idempotencyKey", 8)
        and "idempotencyKey" = 'invite:' || t.id
        and t.purpose = 'INVITE'
        and t."userId" = "subjectUserId"
        and t."tenantId" = "subjectTenantId"
        and t."usedAt" is null
        and t."expiresAt" >= "expiresAt"
    )
    -- Only to the invited user's own saved address.
    and exists (
      select 1 from public."User" u
      where u.id = "subjectUserId"
        and u."tenantId" = "subjectTenantId"
        and u."deletedAt" is null
        and lower(btrim(u.email)) = recipient
    )
  );

drop policy if exists platform_intent_tenant_invite_cancel on public."PlatformMessageIntent";
create policy platform_intent_tenant_invite_cancel on public."PlatformMessageIntent" for update
  using (
    purpose = 'AUTH_INVITE'
    and "subjectTenantId" = nullif(current_setting('app.tenant_id', true), '')
    and status = 'QUEUED'
  )
  with check (
    purpose = 'AUTH_INVITE'
    and "subjectTenantId" = nullif(current_setting('app.tenant_id', true), '')
    and status = 'CANCELLED'
    and "sealedPayload" is null
  );
