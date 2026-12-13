# Shared notification and audit writers: execution contract

**B14/A04/P0-26, 12 December:** rotation, requester-bound approval consumption and redacted real-user audit now share a client. API-key approval/rejection/request logs are required inside their transaction; approval generates no secret and the requester completes once. Other privileged actions and key CREATE/PATCH/revoke keep existing behavior and remain review work; no new notification/secret delivery channel. [Contract and limits](B14_API_KEY_ROTATION_CONTRACT.md).

**B13/P0-25, 12 December:** composed SCIM user/group/default mappings now share the same client with required ScimSyncLog and real-User/key-source audits. Permission-change session/audit effects and email-change sessions/reset/device effects roll back with the request; deletedBy uses the real creator. Committed-usage warnings remain post-transaction/best effort, and standalone callers retain their prior behavior. [Contract/proof/limits](B13_SCIM_MUTATION_CONTRACT.md).

**B12/P0-24, 12 December:** delegated API/SCIM preparation and all request handlers now have temporary credential-derived scope, with existing real write actor/key/source preserved. Last-used key metadata is ordinary scoped/best-effort SQL; this is not a new audit fence. Full SCIM mutation/audit/session/group/log atomicity remains next review, beyond B02's selected user-write proof. [Contract and limits](B12_DELEGATED_API_KEY_CONTRACT.md).

**B10/P0-23, 12 December:** existing communications worker result status and delivery event now share one exact tenant/lease transaction; its optional activity projection reuses that client/savepoint. Automation/NBA/webhook/app effects start after commit under saved scope but remain best effort, as does final-failure fallback. This does not certify their inner writers, introduce a durable effect queue or close wider shared audit/notification roots. [Contract and test limits](B10_COMMUNICATION_WORKER_CONTRACT.md).

**B11/P0-22, 12 December:** inbound lead/case handlers enter saved target scope only after exact existing HMAC proof; admin test signing decrypts its saved secret. No new notification/audit writer was added. Rotation still uses the existing standalone audit path; full capture/side-effect/rotation-audit atomicity remains unverified. Worker B10 is now reproduced before any provider call. [Contract/evidence/limits](B11_INBOUND_HMAC_CONTRACT.md).

**B09-D/P0-21, 12 December:** emergency audit/lifecycle/emergency-tenant writes now share the checked target transaction. Tenant admin discovery and checked notice inserts run after commit in explicit target transactions; platform notices reuse the held checked owner connection. Notifications remain best effort, not new durable A03 events; failed tenant-notice transactions roll back without undoing business changes. [Contract/proof/limits](B09_EMERGENCY_CONTROL_CONTRACT.md).

**B09-C/P0-20, 12 December:** bootstrap Role/User/PlatformAdmin are atomic on a private fixed-purpose client, with empty execution identity and unchanged setup/MFA/session contract. No new platform AuditLog destination/notification bridge. Emergency headless tenant notices remain a source-reviewed context gap for B09-D; [review/next task](B09_PLATFORM_BOOTSTRAP_CONTRACT.md).

**B09-B/P0-19, 12 December:** initial tenant module audit and usage-limit attribution share the creator-checked new-tenant transaction and roll back with every seed on faults or creator revocation during blocked work. No new notifications/AuditLog domain or service grant. [Provisioning contract and next B09-C](B09_TENANT_PROVISIONING_CONTRACT.md). Existing B08/B09-A writer contracts remain.

**B09-A/P0-18, 12 December:** module audit and lifecycle share the checked target transaction with single changes, full legacy flag batches and access-request decisions. Injected audit/lifecycle/decision/flag failures roll back all effects. Resolution notice remains best-effort after commit under the saved target scope, not a new durable A03 contract. [Implementation, acceptance and remaining B09-B](B09_PLATFORM_MODULE_CONTRACT.md). B08 tenant password audit and null-platform audit limitation are unchanged.

**B08/P0-17, 12 December current caller integration:** password reset/expired/self-service tenant audit now uses the credential transaction client and cannot be silently skipped on failure. [B08 authority/tests/limits](B08_PASSWORD_WRITE_CONTRACT.md). Sessions/policy also reuse that client; A03 and authorized notification contracts unchanged. Null-platform audit has no compatible tenant destination and remains a separate architecture gap. Activated wider audit is B09 only; historical adds B07.

**P0-16 current review:** [refreshed callers and object/credential matrix](SYSTEM_CALLER_PERMISSION_MATRIX.md) document all explicit matches and newly reproduced B08/B09 failures. Existing checked writers/A03 pass; wider audit now exits 2. Full caller/effect certification and future service grants remain open; no writer behavior changed in this slice.

**11 December 2026 — A03 approved and implemented/tested locally; the B04 reproduction now passes. B05/B06 focused checks now pass; broader caller/service/release gates remain open.** This is a CRM-internal execution contract, not a new authentication system or a future communications-service database grant. Read the [handoff](AGENT_HANDOFF.md), [runtime review](RUNTIME_PERMISSION_REVIEW.md) and [approved specification](../Unnatify_Communications_Engineering_Spec.md) first.

## Delivered contract

| Entry point | Required authority / execution | Behavior |
|---|---|---|
| `createUserNotification(input, client?)` | Existing authenticated tenant scope, or caller-owned scoped transaction client. Without a client, restricted mode requires a matching ambient tenant | INSERT checks the recipient's saved tenant, active/non-deleted user and mute preferences. Foreign/missing/inactive/muted recipients produce no row; no sensitive lookup result is returned |
| `createUserNotificationForActor(actor, input)` | Actor already resolved by existing authentication/authorized job code, never request body. Reuses the B02 context helper; foreign-target platform work rechecks membership | Temporarily establishes actor/target scope and restores the parent. Used by suspicious-login alerts before session tenant context exists. It does not authenticate an arbitrary supplied actor |
| Null-tenant notification / `createPlatformAdminNotification(input, client?)` | Existing CRM admin/job alert path | Narrow system INSERT-SELECT only to an active, non-deleted **null-tenant** user with active saved `PlatformAdmin` membership. Forces null tenant even if an extra input property exists. This is not a general system notification writer |
| `writeAuditRow(user, row, client?)` | Existing real actor/stand-in resolution and caller authorization | Nonempty tenant/user required. SQL checks saved actor/target relation. Platform exception requires active saved membership/non-deleted user; a flag alone fails. Keeps real `User` FK and source/API-key/impersonation metadata |
| Audit with a client | Caller owns and commits/rolls back that transaction | Audit insertion uses that client; never silently retries the audit on the system pool. Audit returns `AUDIT_ACTOR_SCOPE_INVALID` if no actor/scope row qualifies |
| Standalone audit | Real actor supplied by existing caller | Reuses temporary target scope. This is still a standalone effect, **not** atomic with some earlier record transaction |

`SECURITY` bypasses category muting; it does not bypass recipient ownership or active/deleted checks. Uncategorized notifications retain always-deliver preference behavior for a valid recipient. Preference/ownership checks occur in the same statement as insertion, so a separate precheck cannot become stale before that statement.

With a supplied client, the writer checks its SQL `app.tenant_id`, rather than borrowing unrelated ambient request state or opening another runtime connection. A nonempty foreign SQL scope is rejected in either RLS mode. Under restricted enforcement a blank SQL scope also cannot write; RLS remains a second boundary. Existing RLS-off, context-free CLI/owner-client behavior is retained when SQL scope is blank, with explicit saved-recipient/actor predicates. This does not certify the unrestricted owner credential for production isolation.

Platform membership verification uses the same held client in RLS-off owner transactions, avoiding a second checkout from an exhausted owner pool. In restricted mode the exceptional global platform-actor verification remains a bounded CRM system read; the audit INSERT still uses the supplied restricted client. The disposable test holds both owner connections behind a barrier, then performs concurrent platform audits to verify this distinction.

Tenant audit rows require a real `User` and a non-null tenant in the actual schema. Do not add a synthetic `system` user ID, use an API-key ID as `AuditLog.userId`, or relax the schema. Existing system sources use their already-resolved real stand-in, with the actual source in metadata. Actor authentication/status/RBAC belongs to the caller; the audit writer does not replace those checks. The same-tenant FK check also permits history attribution to a saved user after deactivation, rather than rewriting history.

## Platform destination and transaction boundary

A03 was approved after concrete design review and is implemented locally. Restricted tenant clients still cannot insert a null-tenant platform row; the writer never silently changes their connection. Usage/trial producers persist `crm.platform_admin_notification.requested` v1 on **their tenant transaction**, without global recipient discovery. Only the private CRM worker bridge uses an owner transaction to lock an exact saved type/version/tenant/generation/payload hash, insert checked null-tenant notices and acknowledge the event together. See the [complete approved contract](B04_PLATFORM_ALERT_OUTBOX_DESIGN.md).

`createPlatformAdminNotification(input, client?, deliveryId?)` retains random IDs for ordinary callers. The internal bridge supplies a deterministic UUID-compatible ID per saved occurrence/recipient, uses `ON CONFLICT DO NOTHING`, and rejects an existing ID belonging to another user/tenant. A zero-row acknowledgement rolls back delivery. Recipient activity/membership/preferences are rechecked; SECURITY stays mandatory. Processed events are not replayed after a notification is deleted.

This is a fixed CRM-only bridge, not a general system transaction or future service grant. The future communications role must not gain general INSERT on this purpose. The bridge never calls legacy fetch/ack helpers. B06 now makes those helpers invokers and removes non-owner execution; controlled regrants exist only in disposable tests. Tenant-owned platform users still cannot receive null-tenant rows; do not weaken authorized reader scope to hide incompatible identities.

## Current caller inventory

| Path / caller | Current behavior / remaining limit |
|---|---|
| `password-policy.ts::checkSuspiciousLogin` | Resolved-actor notification and real-user audit retained; full restricted HTTP sign-in remains unrun |
| `usage-limits.ts::notifyAdmins` | Tenant-admin discovery/notices and one typed platform intent share the provided transaction; no runtime PlatformAdmin SELECT grant |
| Seat checks / limit edits | Resolved actor or verified ambient scope; one transaction for alert marker/tenant notice/intent, with existing rearm semantics. Earlier user mutation remains a separate committed operation |
| Storage thresholds | Reads/marker/notices/intent share the alert transaction. Existing projected-upload warning behavior retained; this is **not** atomic byte/file reservation and does not certify upload failure/concurrency |
| Monthly reservation | Limit/timezone/month/counter/dedupe/tenant notice/intent all reuse the client. Standalone reservation owns a scoped transaction; uncounted sources retained |
| `queueCommunicationForTenant` | Supplied client retained; standalone queue now opens a verified scoped transaction so an outbox insert failure rolls back monthly effects as well. Existing policy/savepoint/fallback semantics retained |
| Password reset/expired/self-service tenant audit | B08 verifies credential and locks saved User, then requires audit on the same client as password/history/token/session; five SQL fault tests include audit rollback. Null-platform audit remains a separate domain gap |
| `processModuleTrials` effects | Saved row reread/locked in explicit tenant transaction; warning/expiry, lifecycle/audit, marker, tenant notice and platform intent share it. Eligibility rechecked after lock for extension outside warning window. **B05 now uses bounded saved metadata discovery and exact ID/non-core reread; headless/concurrent/locked race checks pass** |
| `module-health.ts`, `module-emergency.ts`, `module-access.ts` | Existing guards/behavior preserved; wider restricted-mode transaction/discovery/recipient certification still needed |
| `admin.ts` / repository audit callers | Existing client can join the checked audit; earlier post-commit best-effort audit/anomaly effects are not made atomic by A03 |
| Distribution/marketplace/webhooks/exports/journeys/NBA/abuse/CRM and telephony/voice callers | No blanket conversion or provider change. Review each authenticated actor/job scope, recipient and transaction before global credential transition |

## Acceptance and remaining boundaries

- [x] Headless seat checks fail closed without authorized context; supplied timezone/month reads use the reservation client.
- [x] Finite monthly counter, marker, tenant notice and platform intent commit/roll back together; injected standalone queue INSERT failure rolls them back.
- [x] Both runtime connections can be held while finite reservations complete without a third checkout.
- [x] Competing workers, generation fencing, stale recovery, bounded exhaustion, acknowledgement SQL error/zero-row rollback, terminal delivery error and deleted-after-processing behavior covered.
- [x] Strict/oversize/occurrence-mismatch payload rejection, future-version/unrelated-event isolation, recipient membership/activity/preferences/SECURITY and foreign routing refusal covered.
- [x] Seat rearm and scoped concurrent trial warning/expiry pass; locked warning extension has a focused unit regression.
- [x] B05: bounded headless discovery, extension/conversion/deletion/replacement, warning rearm and dependent lifecycle/audit/intent rollback pass in real PG16; retain broader inline expiry/dispatch policy gates.
- [x] B06 nine-function permissions and qualified callable-definer guard pass locally; legacy helpers are not part of the A03 bridge.
- [ ] Explicitly deny the actual future-service principal publication of this internal producer purpose; generated fixture grants are not a service grant list.
- [x] Regenerate the explicit source inventory and fixture object matrix; document caller chains and B08/B09 positive/negative transition controls.
- [x] Remediate B08 tested password mutation callers; retain credential/client/atomicity and real-handler regressions.
- [x] Remediate tested B09-A/B/C/D paths locally; retain actual handler/CLI/fault/race tests.
- [ ] Certify remaining callers, platform-wide auth audit, full ingress/auth/SCIM, Redis cadence/pool/load, packaging and recovery.

## Verification and deployment state

Historical B06/P0-15 evidence: Node 24.24.0 **339 files / 4,048 tests passed**, TypeScript `--noEmit --incremental false` and full CRM lint passed. Disposable PG16.14 focused command passes; activated wider audit exits **0** with no findings in tested boundaries; historical-producer mode exits **2** for B07 only. Broader P0 isolation/release gates remain open. Every harness run includes the new [platform-alert checks](../../scripts/lib/platform-alert-check.ts), [headless trial checks](../../scripts/lib/module-trial-check.ts), [function permission checks](../../scripts/lib/function-permission-check.ts), shared writers, usage context and B01/B02. Existing generated-DB CLI checks pass: lead statuses 21, usage limits 22, lifecycle 30, health 18 and session revocation 6. B07 remains an unapplied normal-dev/VPS activation gate despite the fresh historical/activated local comparisons.

The exact discovery plan was measured with 20,000 unrelated fixture events and uses the new partial index (activated run 8.103 ms before / 0.172 ms after). This is a small local fixture observation, not production load evidence. Registry/processor wiring is tested; the actual Redis worker's five-second cadence was not load-certified.

New [0166 indexes](../../migrations/0166_platform_alert_outbox_indexes.sql) and [0167 function permissions](../../migrations/0167_crm_function_permissions.sql) applied **only to generated databases**; table/RLS policy and actual environment settings unchanged. 0167 changes function security/search paths/EXECUTE ACLs in those fixtures only. No dependency, framework, env variable, normal-dev/VPS data/role/trigger change, provider call, commit/push, deployment or website edit. A02 activation SQL remains outside automatic migrations. Build/Docker/standalone not rerun; B02 compile/earlier restore are historical. P0 exit incomplete; P1 not started.

Historical A03 evidence: `/tmp/comm-p0-a03-full-unit.log`, `-types.log`, `-lint.log`, `-ci.log`, `-after.log`. Earlier iterations caught obsolete transaction/registry mocks, SQL Date/string payload mismatch, an unrelated-event fixture count and an undeclared acknowledgement variable; all corrected before final checks. See [P0-13](PROGRESS.md#p0-13--11-december-2026-a03-transactional-alerts-and-durable-platform-delivery) for detailed continuity and remaining limits. Prior B04-A/B04-B results remain historical in the progress log.

Historical B05 evidence: `/tmp/comm-p0-b05-full-unit.log`, `-types.log`, `-lint.log`, `-touched-lint.log`, `-ci.log`, `-after.log`. No B05 migration/env/dependency or normal-dev/VPS change. [P0-14](PROGRESS.md#p0-14--11-december-2026-b05-headless-trial-discovery-and-locked-races) and the [runtime contract](RUNTIME_PERMISSION_REVIEW.md#b05-local-remediation-bounded-trial-discovery-and-locked-execution) distinguish scheduled-worker completion from remaining inline dispatch/licensing and release gaps.

Historical B06 evidence: `/tmp/comm-p0-b06-full-unit.log`, `-types.log`, `-lint.log`, `-ci.log`, `-after.log`, `-historical.log`; [function plan/limits](B06_FUNCTION_PERMISSION_PLAN.md), [P0-15](PROGRESS.md#p0-15--11-december-2026-b06-function-permissions-and-runtime-guard). New native tests include regrant/RLS/owner/group-chain/default-ACL/temp compatibility; they do not grant the future service a privileged path. No production/normal-dev/schema/env/provider/website change, commit or deployment.
