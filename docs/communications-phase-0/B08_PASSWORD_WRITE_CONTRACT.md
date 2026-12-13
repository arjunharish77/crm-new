# B08: transactional authentication password writes

**12 December 2026 — implemented/tested locally against the latest working files.** The owner authorized the recorded B08 next task with “proceed”. All D01–D23 remain mandatory. This addresses the reproduced restricted-runtime password mutation failure, not full authentication/service/release signoff. [Handoff](AGENT_HANDOFF.md) · [progress](PROGRESS.md) · [permission matrix](SYSTEM_CALLER_PERMISSION_MATRIX.md).

## Scope and authority

Existing reset, expired-password continuation and self-service routes remain canonical. No new public API, credential type, token format, JWT purpose/expiry, migration, grant or environment setting. Existing pending tokens still cannot authenticate as full sessions. Reset does not auto-sign in; a successful expired-password continuation still issues the existing cookie-only session after committing the password transaction.

| Flow | Proof and scope | Transaction and result |
|---|---|---|
| Reset link | Existing opaque token is hashed; bounded CRM lookup discovers its saved user/tenant. A submitted tenant is ignored | Lock that saved User, consume the exact unused/unexpired token with matching user/tenant/hash, read B01 policy on the held client, update password/history, invalidate sibling links, revoke sessions and write tenant audit in one transaction |
| Expired-password continuation | Existing route validates the five-minute password-change purpose and existing account/network rules. Internal mutation now also requires that raw token and verifies its subject/purpose/expiry before and after the User lock | Recheck the saved password is still expired under current policy. First success makes it fresh, so queued/replayed continuations fail. Update/history/link invalidation/session revocation/tenant audit share the transaction |
| Self-service password change | Existing authenticated user plus correct current password; foreign ambient tenant refused | Lock saved User before checking current password/history; current session retained when present, other sessions revoked, links invalidated and tenant audit committed together |

Tenant accounts use existing `withTransaction(subject, ...)`, which selects the restricted pool when enforcement is enabled. No shared password/history helper was changed to unconditional owner execution. `Queryable` is passed through policy/history/User/token/session/audit work; no third runtime checkout is needed while both bounded runtime connections are held.

Null-tenant platform accounts cannot use tenant RLS. A **private fixed-purpose** branch in `password-policy.ts` uses the existing CRM owner client, clears transaction-local tenant/role settings, sets the verified subject, and rechecks saved active platform membership. Only the existing credential-proven password entry points reach it; no exported arbitrary SQL/system transaction callback or future service grant. Empty-string tenants do not select this branch. Owner-mode legacy behavior remains available; production credentials are unchanged.

The saved User must match both ID and tenant, be active and not deleted. Tenant status is reread after the User lock; suspended/missing tenant requires saved active platform membership, retaining the platform exception. An ordinary tenant needs no direct PlatformAdmin table grant. In that exceptional restricted tenant case membership discovery uses CRM system access; legacy/null-platform checks reuse the held owner client.

## Atomicity, concurrency and errors

- All mutation flows acquire the User lock first. Concurrent attempts against the same token or different sibling reset links have one successful credential change. Normal password changes cannot both validate the old password after waiting on that lock.
- Reset-token consumption is a conditional update on exact ID/hash/user/tenant with unused state and `expiresAt > clock_timestamp()`. Revalidation occurs after waiting; transaction-start `now()` cannot extend an expired link.
- Weak/reused passwords roll back token consumption. Missing/zero-row password update, history insert failure, token update failure, session revocation failure or tenant audit failure abort the entire transaction. No best-effort session/audit swallow inside this critical path.
- The current password is checked for reuse even if an older account has no history backfill. History is ordered by timestamp and ID. Only bcrypt hashes are stored. Password/token contents are never included in audit before/after/diff.
- Successful password mutation invalidates other unused links for the same saved user/tenant. Existing reset-token issuance/email delivery are not redesigned or certified by this slice.
- Reset invalid/expired/replayed/mismatched/unavailable subjects return the existing generic 401 at the route. Expired continuation that is no longer valid/fresh returns 401 requesting a new login. Normal incorrect current password remains 400; weak/reuse remains 400. No additional identity details are exposed.
- Existing session-revocation helpers gained optional caller clients; unrelated callers retain their old call shape. Normal auth/session validation continues to consult saved revocation state. Session issuance following an expired-password change is outside the credential transaction: a later issuance failure does not roll the new password back; ordinary login remains the recovery path.

## Actual local evidence

New [real-schema password checks](../../scripts/lib/password-write-check.ts) run by default in the existing [disposable P0 harness](../../scripts/communications-p0-isolation-check.ts), including its unchanged focused CI command. Generated DB/role prefixes are verified, explicit fixture-only grants separate authorization failures from missing SQL privileges, and a generated JWT secret is scoped to the test process. No provider, web server, website or normal development database is used.

- [x] RLS on/off: invoke actual reset, expired-password and self-service POST handler functions against real PG16; successful password hashes, reset without cookie, expired cookie-only response, weak/current-password/replay/purpose errors, correct session revocation/current-session preservation and real-user tenant audit.
- [x] Same token and different sibling links concurrently: one winner. Two normal changes with the same old password: one winner. Two expired continuations: one winner after locked freshness check.
- [x] Token expires while genuinely blocked on User lock: deny after release. Both runtime connections genuinely blocked at a controlled database barrier: both complete after release without a third runtime checkout.
- [x] Inject SQL faults at User update, history insert, token consumption, session revocation and audit insert: whole saved-state fingerprint unchanged after failure.
- [x] Correct credential under unrelated ambient tenant: exact saved subject changes, ambient context preserved, ordinary foreign business read still denied. Self-service cannot borrow a foreign ambient tenant; mismatched saved token user/tenant and wrong continuation subject denied.
- [x] Inactive/deleted subjects, suspended tenant, null-tenant active platform positives in both modes and deactivated platform membership denial.
- [x] Node 24.24.0 unit suite **339 files / 4,052 tests**, TypeScript and full CRM lint. Existing B01/B02/B04/B05/B06/A02 real-schema and legacy owner-mode smoke positives remain.

Focused PG16.14 command exits **0**. Expanded activated audit exits **2 for B09 only**; historical producer adds **B07**, exit 2. Old B08 failure expectations were replaced with the above positive/negative checks, not suppressed. All generated databases/roles removed (0:0), private clusters stopped. Final evidence/logs and corrections: [P0-17](PROGRESS.md#p0-17--12-december-2026-b08-transactional-password-writes).

## Limits and remaining architectural decisions

**AuditLog requires a non-null tenant.** Null-tenant platform password changes previously attempted a best-effort audit that could not persist; this slice preserves their working authentication and explicitly skips that impossible tenant write. It does not fabricate a tenant, relax AuditLog RLS/schema or introduce a parallel log. A durable platform-wide authentication audit destination remains an open architecture requirement for approval before any such schema/domain change. Tenant password audits are now required and transactional. B08 success does not certify complete platform authentication audit coverage.

Tests call actual HTTP handler functions; they do not certify a running Next.js proxy/CSRF/browser/ingress stack or external email delivery. No full SCIM, provider, Docker/build/image/remote CI, production load, backup/key/object restore or global RLS signoff. User/tenant/platform administrative changes after the eligibility check are not all serialized by this password lock; broader concurrency/credential-transition review remains open. Existing admin/email reset issuance and delivery still have their prior independent behavior. No new service principal or generic authorization API.

No migration applied to normal dev/VPS; no actual role/grant/default/flag/trigger/env/dependency change, provider call, commit/push/deployment or website edit. Prior migrations 0165–0167 and A02 producer remain fixture-only. P0 exit is incomplete; P1 not started. **Next: B09 checked platform provisioning/module/emergency transactions**, then remaining caller/credential/release gates. Preserve this auth-only boundary, same-client writes and pending-purpose checks.
