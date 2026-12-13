# B10: scoped CRM communications worker

**Follow-up B12/P0-24, 12 December:** [delegated API-key/SCIM request scope](B12_DELEGATED_API_KEY_CONTRACT.md) is now implemented/tested locally; this document's next-task brief is historical. Continue with remaining SCIM mutation/actor/shared-effect review. B10's future-dispatch/atomicity limits remain; P0 exit incomplete.

**12 December 2026 / P0-23. Locally implemented and tested. P0 release exit incomplete; P1 not started.** This fixes the existing CRM worker boundary. It does not introduce or authorize a new communications-service principal, RPC, database grants or SES state machine. All [approved decisions](../Unnatify_Communications_Engineering_Spec.md) remain mandatory. [Current handoff](AGENT_HANDOFF.md), [progress](PROGRESS.md) and [traceability](TRACEABILITY.md) own continuation.

## Reproduction and scope

P0-22 reproduced B10 with a generated all-day quiet-hours message. Restricted headless execution returned DEFERRED but left nextAttemptAt unchanged; owner mode persisted it. The [expanded probe](../../scripts/lib/communication-worker-ingress-check.ts) retains both controls, resetting the generated due time between modes. It now observes persisted deferrals in both modes. This is a positive replacement of the measured failure, not removal of the probe.

Reviewed entry points: the existing worker registry's `communications.processDue` and secret-protected POST `/api/communications/process-due`. Their credentials, paths and scheduling are unchanged. The public function additionally rejects invalid dates/nonfinite or sub-one limits before database work; positive limits are floored and capped at 100 (default 50). No browser endpoint or service identity was added.

## Execution and database contract

[Implementation](../../src/lib/server/communications.ts) reuses the existing query, transaction, ambient context, provider, timezone, activity and automation modules.

| Boundary | Implemented behavior |
|---|---|
| Global discovery | Existing CRM system reader projects only saved ID and tenant ID. Due outbox selection joins ACTIVE Tenant, orders by due time/ID, bounds the batch. Pending reports have a separate bounded 50-ID discovery. No message body, recipient, provider credentials or report contents leave discovery |
| Scoped execution | A private callback enters the saved tenant with null user/role and retained request ID. Parent context is restored on return or exception. Transactions explicitly replace tenant/user/role GUCs, including legacy owner-mode pooled settings; they do not borrow a human actor |
| Preparation | Ordinary scoped transaction locks/rechecks exact ACTIVE Tenant, then exact saved tenant/message/due status with `FOR UPDATE SKIP LOCKED`. Fresh content and attempts come from that row, never discovery. Moved, future, suppressed, deleted or newly suspended work is skipped |
| Quiet hours/throttle | Same client reads campaign controls, tenant timezone and throttle counts. A deferral must return a saved row before DEFERRED is reported. Expired SENDING messages become QUEUED with cleared lease on deferral, so the old lease cannot bypass nextAttemptAt |
| Claim | Ordinary exact-tenant/due/status guarded update increments attempts and takes a fresh five-minute lease from the per-message wall clock. Claimed transaction commits before provider preparation/network |
| Dispatch | Current ACTIVE Tenant is checked again just before send. A newly paused tenant releases this attempt's lease back to QUEUED and restores the attempt count, or reports LEASE_LOST if ownership changed. Existing provider selection, secret handling, SMTP/HTTP guards, phone templates and unsubscribe behavior remain |
| Result | Separate exact-tenant transaction fences status update with SENDING and this lease. Status and delivery event commit together. Zero-row event insert or event SQL failure rolls back the result, retaining the committed claim; it is not reclassified as provider rejection. Lost leases emit no event/effects |
| Local activity/effects | Existing best-effort activity projection uses the same result client/savepoint. Existing automation/NBA/webhook/app effects start only after successful result commit within saved tenant context. They remain best effort; this is not a durable effect outbox or all-caller certification |
| Retry/fallback | Existing permanent-error/fifth-attempt failure and exponential retry behavior retained. Final-failure fallback remains a separate best-effort existing queue call with source/entity attribution and no fallback chaining. No exactly-once or crash-proof fallback guarantee added |
| Report conversion | Saved report/tenant/PENDING row is locked and reread on the exact scoped client. All recipient inserts and final report update share one transaction. A competing tick skips the locked row, then later rereads completed status. Failure rolls back every inserted recipient; a zero-row recipient insert or completion throws. Historical report status SENT still means enqueued, not provider acceptance |

No database transaction or held transaction client spans a provider call. Short policy/claim and result transactions avoid nested runtime checkouts by passing their client. The existing system discovery credential remains in the CRM only; no future-service access to that owner connection is implied.

PostgreSQL row locking on Tenant requires an UPDATE privilege on at least one column in addition to SELECT. The generated fixture grants table UPDATE explicitly to distinguish permission absence from context failure. **This is not an approved future-service grant.** Resolve the actual principal/operation contract before provisioning it; do not grant broad Tenant writes to a new service just to reuse this CRM worker. No actual grants/defaults changed.

## Acceptance and local verification

The new default [real-PG worker checks](../../scripts/lib/communication-worker-check.ts) run inside the existing [disposable harness](../../scripts/communications-p0-isolation-check.ts); no normal development/VPS database is used.

- [x] Both restricted and RLS-off legacy execution persist quiet-hours deferrals and recover expired leases correctly.
- [x] Saved scope/empty actor GUCs survive contaminated pools, foreign parent context and competing ticks for two tenants.
- [x] Real held message locks skip work; held Tenant locks followed by changed due time, suppression, moved row or suspension skip stale discovery.
- [x] A trigger suppressing the deferral UPDATE cannot produce a false DEFERRED success.
- [x] No configured SMS provider exercises real claims, retry, expiry recovery, fifth-attempt failure and delivery-event persistence without a network call.
- [x] Injected delivery-event failure rolls back local status/event together, preserving only the already committed SENDING claim.
- [x] Injected report completion failure or skipped second recipient insert leaves no partial recipient queue; competing report ticks enqueue exactly one recipient batch. A fixture-only future-time trigger prevents email dispatch during this check.
- [x] Two-slot runtime/owner pools and a held owner slot finish; generated scope/fault functions are removed before schema inventory.
- [x] New eight unit scenarios cover fresh saved body/scope, provider outside transaction, effects after commit, pause before dispatch, lost lease, local post-acceptance persistence failure and invalid batch bounds.
- [x] Existing connector/phone/SMTP destination/unsubscribe/quiet-hours/timezone/throttle/lease/fallback/report/suspension regressions remain passing. Their SQL mocks reread saved fixtures through a shared test helper; the real-PG tests independently prove locking and isolation.

Node **24.24.0**, PostgreSQL **16.14**. Full unit **341 files / 4,070 tests**; TypeScript and full CRM lint pass. Focused CI-equivalent native mode exit **0**. Expanded ID-only audit exit **0 / NO_BLOCKERS_IN_TESTED_BOUNDARIES**; historical producer exit **2 for B07 only**. Generated databases/roles **0:0**, private clusters stopped/removed. No provider was called. Temporary evidence: `/tmp/comm-p0-b10-{focused,context,unit,types,lint,ci,after,historical}.log`, native `-run` logs and scanner JSON. Source/scenarios and these recorded limits are durable; /tmp paths are not handoff dependencies.

## Limits and release gates

These tests do not prove actual provider acceptance, SMTP/HTTP delivery, running cron authorization/proxy ingress, worker scheduling under load, all automation/NBA downstream transactions, or durable exactly-once effects/fallback. The mock accepted-send tests complement real no-provider SQL tests; they are not a live integration. Activity projection retains its prior savepoint/best-effort policy. Existing throttle count is not a cross-message atomic reservation/fairness budget.

Suspension after the last pre-dispatch check cannot recall an already-started provider request. Existing generic lease recovery/retry can duplicate externally accepted messages after a crash or local persistence failure. The approved future SES UNKNOWN_ACCEPTANCE, reservation/reconciliation and send-permission fence are separate requirements; this existing worker is not their implementation. D23 default-off/inline trial and full dispatch licensing remain open.

No migration/table/index/dependency/environment change, normal-dev/VPS database mutation, production role/flag/notification cutover, provider send, commit/push/deployment or independent website change. Prior migrations/ID-only producer remain fixture-only. Actual service credentials/ACL/defaults/external SQL, source/image/remote CI/full relevant smokes, capacity/Redis/queue budgets, protected DB/roles/files/keys/off-host recovery and reader-first rollout remain gates.

## Next task

Review the remaining API-key/SCIM delegated-auth and wider shared-effect roots against the [principal matrix](SYSTEM_CALLER_PERMISSION_MATRIX.md). Start saved credential discovery, active tenant/user/role binding, preserved actor/source/RBAC and scope restoration; add real generated positive/negative controls before assigning any new finding IDs. B02's SCIM user-write checks and B11's HMAC proofs must remain. Do not introduce a generic owner callback or bypass existing action/record/field permissions. A new service identity, private endpoint/job-proof/grant or platform-wide audit domain needs a concrete design and owner approval first. P0 stays open.
