# B11: existing inbound HMAC authentication and target scope

**Follow-up B10/P0-23, 12 December:** the next-task brief below is historical. [B10 worker/report scope](B10_COMMUNICATION_WORKER_CONTRACT.md) is now implemented/tested locally; expanded ID-only audit exits 0 for tested boundaries, historical producer B07 only (exit 2). B11 full capture/ingress limits remain. Next: delegated-auth/shared-effect caller review; P0 release incomplete.

**12 December 2026 · P0-22 · local implementation.** [Handoff](AGENT_HANDOFF.md), [progress](PROGRESS.md), [permission matrix](SYSTEM_CALLER_PERMISSION_MATRIX.md). D01–D23 remain mandatory. This advances D09/D23 and T01/T26 prerequisites, not a new communications service identity or full inbound integration certification. **B10 worker transition remains open; P0 exit incomplete; P1 not started.**

## Reproduced before remediation

The expanded disposable PostgreSQL audit was extended with [worker/ingress probes](../../scripts/lib/communication-worker-ingress-check.ts). Before product changes, the activated-ID fixture exited **2**, reproducing:

- **B11:** the real verifier accepted a signature against an encrypted saved tenant secret in owner mode, but returned NOT_CONFIGURED under restricted RLS with absent or foreign ambient scope. Both public lead/case routes authenticated before establishing tenant scope; an ordinary IntegrationSetting read could not discover their credential. No credential or payload contents were printed.
- **B10:** a generated due message with embedded quiet hours was globally discovered and reported DEFERRED under restricted mode, but nextAttemptAt did not change. The owner-mode control saved the deferral. The fixture explicitly excludes other pending work and reaches the quiet-hours branch before sendMessage, so no provider is contacted. Wider claim/result/report/effect and dispatch-policy issues are not inferred from this one proof.

The native source keeps computed findings/positive controls; it does not retain an obsolete expected B11 failure. Historical B07 remains independently observable without ID-only fixture activation. Initial evidence: `/tmp/comm-p0-b11-before{,-run}.log`; durable audit/check sources and P0-22 record preserve the method/results when temporary files disappear.

## Fixed credential discovery

[inbound-webhooks.ts](../../src/lib/server/inbound-webhooks.ts) now has a **private exact-purpose credential projection** on the existing CRM system pool. It selects only the saved tenant ID, active flag and current/previous encrypted secrets with grace expiry for IntegrationSetting type INBOUND_WEBHOOK, joined to the exact active Tenant. No arbitrary integration type, settings object, user/role or caller-selected SQL is exposed. The saved tenant must equal the selector. Existing uniqueness is IntegrationSetting `(tenantId,type)`; no new index or migration was needed.

This is the same existing HMAC credential, not a new token, endpoint, identity, key-management system or future service grant. The path tenant selects the credential; **only its valid signature** establishes authority. The ordinary admin settings/rotation reader remains on the scoped pool. Do not change all IntegrationSetting reads to system access or give the future communications role general access to secrets.

Preserved protocol:

- SHA-256 HMAC over the exact `${timestamp}.${rawBody}` string; no JSON reserialization before proof.
- Existing five-minute absolute clock window, missing/stale/invalid/not-configured results, current/previous decryption with legacy plaintext compatibility and 24-hour rotation grace.
- A disabled setting, missing secret, wrong saved tenant or inactive workspace cannot authenticate. Workspace-active rejection now applies in owner mode too, as required for business ingress.
- The old server-wide WEBHOOK_SIGNING_SECRET remains rejected. Pure verify returns the same `{ok:true,mode:"hmac"}` shape, never secret material or a session, and does not enter ambient scope.
- Signature input must be exactly 64 hexadecimal characters. Buffer hex parsing formerly tolerated a valid digest followed by invalid trailing characters; that malformed form is now rejected before credential lookup. Upper/lower hexadecimal remains valid; no legitimate canonical digest changes.

A corrupt encrypted credential still fails closed through the existing error handling; this slice does not add a repair workflow or expose the encryption key. No actual environment/key was changed.

## Verified downstream scope

The existing [lead handler](../../src/app/api/integrations/inbound/leads/[tenantId]/route.ts) and [case-message handler](../../src/app/api/integrations/inbound/case-messages/[tenantId]/route.ts) now invoke `runVerifiedInboundWebhookRequest` around their original parse/validation/capture work. The helper itself resolves/verifies the credential each call; an arbitrary boolean result or body tenant cannot bypass it.

After proof only, run an ALS scope for the saved target tenant, clear user/role identity, preserve request ID, execute the existing domain function and restore the parent on return/throw. No platform-admin or user impersonation is invented. Domain module gates, validation, attribution, attachment rules and response conventions remain in their original functions. The helper is not one transaction spanning the whole capture; existing domain writers retain their own transactions and side-effect behavior.

The lead route preserves generic signature 403, stale-timestamp messaging, signed invalid-JSON/validation 400 and existing duplicate/success responses. Case validation/duplicate and Service Desk REJECTED response behavior remain. A valid signature is checked before parsing or reaching business SQL. No new public route, cookie or login token was added. This preserves existing Service Desk ingress; it does not add an inbound email mailbox to the new Communications product.

Authorization is checked against the active saved setting/workspace at verification time. This does not lock the setting/tenant through every later business write or promise atomic revocation during capture. No new rate/ingress size/nonce protocol was introduced. Same proof within the five-minute window is still subject to the existing domain idempotency behavior; HMAC is not exactly-once execution.

## Admin test signature

The existing `sendTestInboundWebhookPayload` now signs with `readStoredSecret(currentSecret)`, matching the admin-visible plaintext and real verifier. It previously passed the stored ciphertext envelope into HMAC. The native test deliberately uses an invalid business payload to exercise the real console signature without creating/sending anything, then proves the generated signature verifies. Existing module gate, capture error reporting and encrypted storage stay intact.

Rotation and its audit reuse the existing implementation; this change does not claim rotation/write/audit are one atomic transaction. No synthetic platform audit destination was introduced.

## Evidence and explicit limits

[Default native proof](../../scripts/lib/inbound-hmac-check.ts), after B09-D in the existing generated harness:

- Restricted and owner verification of encrypted current/previous secrets; disabled setting, missing/wrong tenant, inactive workspace, expired grace, wrong key/body/timestamp and malformed signature rejection. Legacy plaintext, real rotation and admin test signature remain compatible.
- Callback enters the saved tenant with null user/role, retains request ID, restores a foreign parent on success/throw, rejects foreign reads/writes under RLS and keeps concurrent tenants isolated. Body tenant does not choose scope; rejected proof never runs callback.
- Actual lead/case handler functions: invalid proof/JSON/validation, existing module gates, positive duplicate lookup/write under the target scope and unchanged foreign state. These are real SQL/handler calls, not a running Next/proxy/browser test.
- Both runtime connections held while pure verification completes through the owner pool; one owner slot held while verified scoped callback completes. No extra nested owner checkout or fallback to owner for ordinary business DML.
- Four additional unit regressions cover malformed digest suffix, mismatched saved tenant, callback authority/parent cleanup and plaintext test signing. Final unit/type/lint/native outcomes are recorded in [P0-22](PROGRESS.md#p0-22--12-december-2026-b11-inbound-hmac-and-b10-worker-reproduction).

**Not established:** full new lead/case creation and assignment/field masking, real attachment/storage/auto-ack, capture/retry idempotency concurrency/atomicity, reverse proxy/body/rate/CSRF controls, representative load, provider signatures, remote CI/image, actual runtime credentials or protected recovery. In particular, the existing inbound lead stand-in query does not filter active/deleted users despite its error wording, and lead/event idempotency/rotation audit are separate writes; these remain source-review follow-ups, not newly demonstrated finding IDs or silent fixes. Preserve existing API-key/SCIM authentication and audit contracts.

## Next B10 task

1. Keep the existing [quiet-hours reproduction](../../scripts/lib/communication-worker-ingress-check.ts) and all earlier default native checks.
2. Review worker/process-due entry authority, bounded ID/tenant discovery, saved row/tenant reread, exact scope for deferral/claim/network/result/effects and report-delivery root. Preserve lease ownership and avoid holding SQL transactions across provider calls. A path tenant or global message read does not set execution context.
3. Test current-provider behavior with controlled local doubles/fixtures, concurrent workers/claims, locked tenant/row changes, rollback, no-context/foreign parents, finite pools and paused/trial policy. Fix demonstrable context/persistence defects without silently changing fallback or uncertain-acceptance semantics.
4. SES UNKNOWN_ACCEPTANCE, reservation/event reconciliation and the new service principal/private operations remain separate P1 contracts. New identity/grant/domain changes need concrete review/approval. No live send, global RLS flip, production deployment or website restart follows from P0 test success.

**State:** local source/tests/docs only. No persistent schema, dependency, env/key, normal-dev/VPS role/default/flag/trigger/data or website change; no provider request, commit/push/deploy or activation. Existing 0165–0167/A02 remain fixture-applied only.
