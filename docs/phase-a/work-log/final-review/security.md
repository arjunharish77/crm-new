# Final review — security, auth, authorization, secrets

Reviewer area: session/request auth, admin rule, MFA/TOTP, network allowlist, secrets at rest, SCIM,
suspension refusal, outbound fetch/SSRF, record access (form fills, public submit, cases, call logs,
exports, unsubscribe, provider webhooks). Telephony settings / request / click-to-call files are
out of scope (in flight).

Verification: read code paths end to end (paths below). Ran 30 targeted vitest files
(auth, platform-admin-mfa, workspace-networks, mfa*, totp, scim*, api-keys*, secret-*,
telephony-secrets, safe-fetch*, outbound-request-guard, no-bare-fetch, form-fills, call-log-access,
export-access, communications-provider-webhook*, unsubscribe-one-click, rate-limit,
inbound-webhooks, user-role-admin-authorization, tenant-admin, impersonation-guard):
**30 files / 429 tests pass.**

## Summary

| Severity | Count |
|---|---|
| Critical | 0 |
| Important | 2 |
| Minor | 9 |

Overall the area is in good shape: one choke point (`resolveUserFromPayload`) carries the MFA gate,
suspension, session and network checks; no other code verifies a session JWT; sign-in routes
(password, MFA verify, expired-password change) all apply the network rule; TOTP replay and
backup-code races are closed atomically; secrets are sealed on write and read back with a legacy
fallback; `safeOutboundFetch` pins DNS, refuses redirects and caps size/time; provider webhook
tokens are per connector and compared in constant time; the old global-secret webhook is a 410.

---

## Important

### I1. Partner roles still get supervisor/admin powers through ad-hoc `modules.admin === "full"` checks (contradicts the A1-2 invariant)
Confidence: high on the code path; medium on likelihood (needs an admin to give a partner role
Admin & Settings = Full, which the role editor allows — `src/components/roles/role-editor-dialog.tsx`,
`src/app/dashboard/settings/access/roles/role-dialog.tsx` have independent module selects, and
`createTenantRole`/`updateTenantRole` (`src/lib/repositories/auth-admin-postgres.ts:555-579`) accept
any permissions).

A1-2 made "admin" = `isTenantAdminPermissions` (Admin & Settings Full **and not a partner role**,
`src/lib/tenant-admin.ts`). `auth-admin-postgres.ts:353` and the new `call-log-access.ts` use it, but
these older checks were left on the raw rule and still treat a partner role with admin=full as a
supervisor/admin:
- `src/lib/server/call-recordings.ts:17-19` `hasRecordingAdminAccess` → `getCallRecordingForTenant`
  (`:92`) lets that partner play/download **every call recording in the workspace** (routes use
  `requireCurrentUser`, so partners reach them).
- `src/lib/server/call-center.ts:19`, `call-scripts.ts:20`, `agent-availability.ts:20`,
  `call-campaigns.ts:64`, `call-queues.ts:30`, `src/app/api/disposition-groups/**` and
  `src/app/api/disposition-outcomes/[id]/route.ts:8` (supervisor gates).
- SQL recipient/actor lookups without the partner exclusion: `src/lib/server/voice-providers.ts:366-370`
  (`tenantAdminIds`), `src/lib/server/voice-bot-calls.ts:119-123` (fallback actor stamped
  `isTenantAdmin: true`).
- `src/lib/server/crm.ts:1224` `normalizeDashboardPersona` still uses `recordAccess === "ALL"` as admin
  (cosmetic: picks the admin dashboard preset; partner is handled first).

Fix: replace each `rolePermissions?.modules?.admin === "full"` with `isTenantAdminPermissions(rolePermissions)`
(or rely on `user.isTenantAdmin`, already computed by the new rule), and use `TENANT_ADMIN_ROLE_SQL`
in the two SQL lookups. Optionally refuse saving a role with `isPartnerRole: true` and
`modules.admin !== "none"` server-side so the UI promise ("blocked from admin/settings screens") holds.

### I2. Suspension refusal (A4-12) covers API keys and SCIM but not marketplace app credentials
Confidence: high.
`authenticateMarketplaceAppRequest` (`src/lib/server/marketplace-inbound.ts:77-135`) — the other
bearer-credential path into tenant data (`/api/v1/apps/**`, reads and writes leads/opportunities) —
never reads `Tenant.status`. A suspended workspace's installed apps keep reading and writing records,
which is exactly what BE-18 set out to stop for API keys ("a workspace suspended for non-payment or
spam keeps writing leads").
Fix: join `Tenant.status` in the `TenantAppSecret` lookup (or a one-row check after the match) and throw
a new `WORKSPACE_SUSPENDED` reason mapped to 403 in `http.ts`, mirroring `api-keys-postgres.ts`.
(Public forms and the HMAC inbound-lead webhook also still accept submissions for a suspended
workspace; that may be intended — capture keeps working — but should be a stated decision.)

---

## Minor

### M1. Outbound webhook-subscription signing secrets are still plain text
`"WebhookSubscription".secret` is written/read raw (`src/lib/server/crm.ts:2124-2152`,
`src/lib/server/webhook-outbox.ts:130-173, 385-399`). Same class as SEC-10 (the inbound webhook secret
was encrypted); it was simply not on the audit's list and is not in the backfill
(`src/lib/server/secret-backfill.ts`). Fix: `sealSecret` on write, `readStoredSecret` on sign, add to
the backfill. Confidence: high.

### M2. Background jobs re-resolve the requester with the raw, un-gated user
`getCurrentUserById` (no MFA gate, no deletedAt/status/suspension checks) is used to act as a user in
the worker: `src/lib/server/exports.ts:1146` (export re-check), `crm.ts:1942` (imports),
`marketing-communications.ts:664`, `marketing-journeys.ts:1140`, `applications-postgres.ts:313`. A
non-MFA platform admin is `isPlatformAdmin: true` there although every request path treats them as an
ordinary user; and the export re-check ("the person's role may have changed since they asked") does not
refuse a since-deactivated/deleted requester. No escalation found today (the queue-time check runs on
the gated user; record scope ignores `isPlatformAdmin`), but the gate's stated guarantee ("this one
switch removes … together") doesn't hold off-request. Fix: a small `resolveActingUser(id)` that applies
the same deletedAt/status/suspension/MFA-gate rules and use it in these jobs. Confidence: high (code),
low impact.

### M3. Non-MFA platform admins keep the platform-admin exemptions from suspension and status
`src/lib/server/auth.ts:148,153` exempt `user.isPlatformAdmin` (raw) from tenant suspension and the
INACTIVE check before the MFA gate (`:165`) demotes them. A platform admin whose user row sits in a
suspended tenant, or is INACTIVE, gets in as an ordinary tenant user while MFA is pending. Fix: compute
`platformAdminMfaPending` first and use the effective flag for those two exemptions. Rare in practice
(platform admins normally have no tenant). Confidence: high.

### M4. Case update still accepts cross-workspace type/priority ids
P5 added tenant checks for `typeId`/`priorityId` on create (`src/lib/repositories/cases-postgres.ts:314-315`)
but `updateCaseForTenant` (`:397-400`) copies `typeId`/`priorityId`/`queueId` from the body unchecked;
create also leaves `statusId`, `ownerId`, `relatedPartnerId` unchecked. Effect: a case pointing at another
workspace's rows (the tenant-joined views then hide it); no data read across tenants found. Fix: the
same `select id … where "tenantId" = $1 and id = $2` checks on update and for the remaining ids.
Confidence: high.

### M5. Public form submit stores unbounded `utm_*` keys
`validatedFormAnswers` (`src/lib/repositories/forms-postgres.ts:694`) keeps every `utm_*` string key from
the payload with no count/length cap; route handlers have no body-size limit. Rate limits (10/h per IP,
per-form ceiling) bound it, but one submission can still write a large jsonb. Fix: whitelist the five
standard UTM keys and cap length (e.g. 200 chars). Confidence: high.

### M6. Provider webhook endpoint: no rate limit, reads the whole body before the size check
`src/app/api/communications/webhooks/provider/[configId]/[token]/route.ts` reads `request.text()` before
the 64 KB check and has no per-IP/per-connector limit. Token entropy (2×uuid v4) makes guessing
infeasible and the id column is text (a bad id gives the uniform 404), so this is hygiene. Fix: check
`content-length` first and add a light `checkRateLimit` per IP. Confidence: high.

### M7. `no-bare-fetch` test is easy to sidestep
`tests/no-bare-fetch.test.ts` counts `fetch(` / `globalThis.fetch(` and http(s) imports only:
`fetch.call(...)`, an aliased `const f = fetch`, `undici.request`/`net.connect` or `nodemailer` aren't
caught, and `voice-bot-knowledge.ts` (allow-listed) checks each hop with `assertSafeOutboundUrl` but
connects unpinned (DNS-rebinding window). Acceptable while voice bots are on hold; note it for later.
Confidence: high.

### M8. Dead error branch after the guard's generic message change
`src/lib/server/voice-bot-knowledge.ts:131` maps errors containing "resolved" to
`VOICE_BOT_KNOWLEDGE_URL_NOT_FOUND`, but `resolveSafeOutboundDestination` now always says "This
destination is not allowed" (A6 Q3 ruling), so every failure reads as "unsafe". Cosmetic; drop the
branch or key it off an error code. Confidence: high.

### M9. `sealSecret` stores any value already shaped like ciphertext as-is
`src/lib/server/secret-encryption.ts` `sealSecret` skips encryption for a `v1:a:b:c` string. A user-typed
provider password of that shape is stored raw and later fails to decrypt (provider breaks). Harmless
security-wise (ciphertext from another workspace would only decrypt with the same server key, i.e. an
admin pasting a value they could already read). Fix: seal user-supplied values unconditionally and keep
the pass-through only for the backfill/rotation callers. Confidence: high.

---

## Checked and found sound (no finding)

- **Session/network:** only `resolveUserFromPayload` verifies session JWTs (no other `jwt.verify` /
  `verifyAuthToken` callers). Network check runs before tenant context; exempts MFA'd platform admins and
  impersonation sessions; partners per workspace switch; logout alone skips it; SSE re-checks every 30 s
  with the same exemptions. Sign-in, MFA verify and expired-password change apply the rule. `clientIpFromHeaders`
  takes XFF[0]; Caddy (only ingress, only 80/443 published, no `trusted_proxies`) overwrites client XFF.
  Missing IP → refused. Global policy row never used for networks. Generic security-policy update can't
  write IP fields (`EDITABLE_FIELDS`, no jsonb).
- **Admin rule:** `isTenantAdmin` computed only via `isTenantAdminPermissions`; migration 0150 promotes
  non-partner ALL roles; SCIM (A1-3) refuses minting/changing admins, expires reset links and trusted
  devices on email change; default-role and team-default paths checked at use time.
- **MFA/TOTP:** step claimed atomically (`mfaLastTotpStep < step`), reset on (re)enrolment/disable/admin
  reset; backup code consumption is `where used = false`; enrolment needs current password, refused while
  on, rate-limited; `/api/mfa/` blocked while impersonating; constant-time HOTP compare.
- **Secrets at rest:** API keys (current+previous), provider/external `secretConfig` envelopes, inbound
  webhook, TOTP seeds, telephony secrets sealed on write; backfill uses compare-and-set; production refuses
  to run without `MARKETPLACE_SECRET_ENCRYPTION_KEY`. Provider list/upsert/rotate are `requireTenantAdmin`
  and redact `secretConfig`; webhook URL only in admin responses; inbound secret only to integrations-full.
- **Outbound:** IPv4 blocklist complete for private/reserved; IPv6 allowlist 2000::/3 minus 6to4/Teredo/doc;
  mapped forms handled; pinned lookup refuses other hostnames; redirects manual; timeout covers DNS.
  SMTP limited to mail ports + public addresses.
- **Record access:** form fills check every linked record, consistency between them, module write levels,
  and refuse answers that would edit an existing record; signed-in email-match only to visible leads.
  Public submit takes no record ids and validates options/patterns server-side. Cases route checks link
  visibility. Call-log view/link gated by agent/record/notification/admin. Exports: access table +
  worker re-check; download bound to requester. Unsubscribe uses the unguessable outbox UUID (ruling).
  Constant-time compares everywhere a secret is compared (API keys, inbound HMAC, provider token, Plivo,
  voice-bot, signed URLs).
