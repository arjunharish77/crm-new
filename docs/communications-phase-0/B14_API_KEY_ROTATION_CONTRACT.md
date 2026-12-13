# B14 / A04: atomic API-key rotation and requester completion

**12 December 2026 — P0 local implementation, P0-26.** Requirements touched: D09/D12/D23 and T01/T11/T26 prerequisites. All approved D01–D23/T01–T30 remain mandatory. No production/normal-development database, website, environment, dependency or persistent schema change.

## Product decision and measured gap

**A04 approved:** the owner selected **“Requester completes the approved rotation and copies the secret once.”** Do not ask this again. Approval authorizes the original requester's later rotation; it must not rotate secretly in the approver's request or deliver the secret to the approver. This is a concrete local workflow decision, not new service/principal/grant approval.

Before changing the rotation code, the real generated PostgreSQL 16 expanded audit reproduced B14 in both runtime modes. Two actual domain calls read the same outgoing secret, then waited on a held key row. Both returned success, but the final current/previous pair omitted one newly returned secret and retained the stale original predecessor. The before audit exited **2 / B14 only**. This is a concurrent domain-write reproduction, not a claim of a running-browser attack or unrelated authorization bypass.

Source review also found that the API-key approval executor awaited rotation then discarded its returned secret. The normal UI displayed “Approved and applied,” with no requester completion. That missing delivery contract was raised to the owner before implementing A04.

## Current administration audit and reuse

| Operation | Existing functionality reused | Current boundary / remaining gap |
|---|---|---|
| List | Existing tenant-admin session guard, API feature gate, explicit tenant query, public response redaction | Actual native list redaction passes. Complete UI/proxy and broad key administration certification remain open |
| Create | Existing tenant-admin/impersonation guard, random secret, sealed storage, shown-once response, scoped INSERT and duplicate-name error | **Now B15:** validated input, shared key-administration transaction and required CREATE audit; see [B15](B15_API_KEY_ADMINISTRATION_CONTRACT.md) |
| Edit | Existing tenant-admin route, explicit tenant/key UPDATE, scope/rate/IP/expiry settings and duplicate-name handling | **Now B15:** validated fields, saved admin after the key lock, revoked-key refusal and required UPDATE audit |
| Revoke | Existing soft revoke retains history, stamps revokedAt and disables the key, scoped tenant/key UPDATE | **Now B15:** idempotent (original revokedAt kept), saved admin after lock, one required REVOKE audit; still no recall of already-authenticated requests. Rotation now refuses revoked keys |
| Rotate | Existing secret encryption, one previous secret/24-hour grace, tenant-admin and impersonation policies, secret shown once | B14 now locks the saved key, rereads authority, rotates and commits a redacted required audit together |
| Approve/reject/complete key rotation | Existing PrivilegedActionRequest, SecurityPolicy, admin guards, audit writer, settings/approval pages and dialogs | A04 uses existing PENDING → APPROVED → EXECUTED; no new table, principal, queue, secret vault or generic workflow engine |

Relevant code: [repository](../../src/lib/repositories/api-keys-postgres.ts), [private scoped transaction](../../src/lib/server/api-key-rotation-context.ts), [facade](../../src/lib/server/api-keys.ts), [approval integration](../../src/lib/server/privileged-actions.ts), [rotation endpoint](../../src/app/api/settings/api-keys/[id]/rotate/route.ts), [API-key UI](../../src/app/dashboard/settings/security/api-keys/page.tsx) and [approval UI](../../src/app/dashboard/settings/security/approvals/page.tsx).

## Scope, authority and atomic rotation

- Existing session/MFA/admin guards remain at HTTP entry; the helper is internal composition, not a new authentication method. Tenant/actor come from the saved server identity, never request body. Independent delegated-key permissions and B12/B13 authentication policies remain unchanged.
- Establish temporary exact tenant/real actor scope through existing context/transaction helpers; clear inherited user/role GUCs transaction-locally in both modes. Parent scope restores on success/exception.
- Lock the exact tenant/key row **before** reading its secret and rechecking the saved active/undeleted tenant administrator/current role. Platform support uses the existing saved PlatformAdmin proof; no caller flag alone grants it. Active tenant/API-access checks remain, with the established verified platform support exception.
- Current policy is read on the same client. If approval is required, direct rotation without proof is refused in the domain function as well as the route. Supplying an approval ID always validates/consumes it, even if policy has subsequently been turned off.
- Read the locked current secret, seal it as previous, generate/seal the new secret, save the existing grace period, consume any approval and insert a redacted real-user audit in one transaction. Every required DML must return its row/count. The response containing the new secret is returned only after commit and uses `Cache-Control: no-store`.
- Each audit contains public key configuration and operation/request ID, with neither secret nor previousSecret plaintext/ciphertext. Approval payload contains only an opaque SHA-256 version of the **stored current credential**, not the new secret. It does not bind every unrelated key setting.
- Concurrent rotations serialize against the saved row. The latest successful rotation is current and its immediate predecessor is previous. A third rotation replaces that predecessor: this is the existing single-previous policy, not a promise that all older secrets survive 24 hours.

## A04 workflow

1. Original tenant admin selects **Rotate**. If approval is off, existing immediate rotation remains. If on, save a request bound to tenant, key, requester and current stored-secret version; audit it atomically. Repeat clicks reuse that request for the same version while PENDING/APPROVED.
2. A different current administrator reviews the request. API-key approve/reject operations lock and reread saved state/authority, then make one decision with required audit. Rejection remains available when API Access is disabled; it still requires the saved administrator and scoped pending request and cannot change the key. Approve sets **APPROVED**; it does not change the key, generate plaintext or return a secret. Other approval action domains retain their prior execution contracts.
3. Requester returns to **Settings → Security → API keys**, chooses **Refresh**, then **Complete rotation**. The approval queue also links their approved request to that page. Other admins see that it awaits requester completion.
4. The existing rotation endpoint receives `{ "approvalRequestId": "<approved-request-id>" }`. Lock the key then request, verify exact tenant/key/action, original requester, distinct recorded approver, APPROVED status and stored credential version. Generate the secret only now. Credential change, request EXECUTED/executedAt and audit commit together.
5. One concurrent completion wins. Reused, wrong-requester/tenant, wrong action/status or stale-version proof cannot rotate. Audit failure or skipped approval consumption rolls back the credential and leaves the approval usable for a legitimate retry. A changed credential requires a fresh request; the UI provides **New request** for that situation.
6. Secret appears in the existing requester-only shown-once dialog. It is not stored in request payloads, notifications, URLs, UI persistence or audit snapshots. If the committed response is lost, the secret is not recoverable through a second claim; request a new rotation. This is the established shown-once credential model, not guaranteed network delivery.

The requester-specific list uses the existing approval endpoint with `kind=api-key-rotation`; identity is derived from the authenticated user and only their pending/approved API-key requests are returned. The normal approval queue's scope remains unchanged. No automatic polling or new messaging notification channel is introduced.

## Verification

Durable native scenarios: [rotation race/check](../../scripts/lib/api-key-administration-check.ts), [approval flow](../../scripts/lib/api-key-approval-check.ts), default [isolation harness](../../scripts/communications-p0-isolation-check.ts) and retained optional expanded audit. Core concurrent rotation/encryption/grace/list and bearer checks run in both modes. Tests include required-audit rollback, exact tenant/parent/impersonation denial, a real key-lock wait with administrator permission removal, forged platform/missing actor refusal and limited pools.

A04 runs in both modes: pending request dedupe, no mutation/secret on approval, self/foreign/wrong-requester refusal, real decision and completion races with one winner, replay/stale-version rejection, skipped consumption, rejection with API Access disabled and approval/completion audit rollback. Fixture states/functions/roles are restored/removed before catalog capture. These are actual SQL/domain calls, not a running IdP/browser/proxy. Existing authority/encryption unit tests mock the private boundary; native tests independently cover it.

Full unit **342 files / 4,091 tests** includes eleven new route regressions for admin gating, immediate/pending/claim paths, server-derived identity, invalid proof shape, safe errors and no-store secret response. TypeScript/full lint and lockfile/all 50 environment declarations pass. Full native focused/expanded ID-only checks exit **0**; historical producer remains **2 / B07 only**. Final cleanup verifies generated databases/roles **0:0**, private clusters stopped/removed. [Progress](PROGRESS.md) records failed fixture attempts, exact evidence and limits; [handoff](AGENT_HANDOFF.md) is the resume point.

## Local rollout compatibility and remaining gates

- No migration or env addition. Existing rows/table/statuses/fields are reused. New pending requests contain a credential-version binding; older pending rotation requests lack it and **must be rejected/resubmitted**, not blindly grandfathered. Old EXECUTED records are historical; lost earlier secrets cannot be retrieved and require another authorized rotation.
- Deploy the compatible CRM backend and UI together and drain older approval handlers before resuming approvals. An old handler can still rotate/discard a new request's secret. No production rollout, commit, image build or deployment was performed here.
- Fixture SELECT/write privileges needed for row locks and audits are current CRM test permissions, **not** future communications-service grants. Platform membership still uses the existing narrow CRM-only reader. No new service receives API-key secret or user-administration access.
- Tenant saved authority is checked after the key lock; SQL locks can contend/deadlock/time out and errors roll back. Not all absent-policy insertion, global platform membership, revoke/rotation/authentication races or ingress/session lifetimes are certified. No new arbitrary retry or full key-request expiration/cancellation policy.
- Remaining creation/edit/revoke validation/audit/impersonation/shared effects, other privileged action domains, representative batch/load/Redis/pool budgets, UI/browser/CSRF/proxy, fresh production build/image/Docker/remote CI/full smokes and protected real recovery remain open. Earlier successful build/demo restore are historical evidence only.
- Existing B01–B13/A02/A03 controls remain; future service principal/private-operation/grant/platform-wide audit contracts, SES uncertainty and D23 dispatch remain separate approval/release work. **P0 release incomplete; P1 not started.**
