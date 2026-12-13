# Communications P0: local implementation and execution contract

**B14/A04/P0-26, 12 December current state:** [atomic rotation and requester approval](B14_API_KEY_ROTATION_CONTRACT.md) now lock the saved key, recheck administrator authority and commit secret rotation/approval consumption/redacted audit together. Before PG16 audit reproduced concurrent returned-secret loss; positive controls now pass. Owner approved requester completion: approval leaves the key unchanged, and the original requester completes once through the existing UI. Both-mode SQL races/replay/stale/wrong-actor/rollback and **342 unit files / 4,091 tests**, TypeScript/full lint pass. Focused/expanded ID-only audit **0**; historical producer **2 / B07 only**. No migration/env/production/provider/website change. P0 incomplete/P1 not started. Remaining key CREATE/PATCH/revoke/shared-effect and release/service-permission gates remain open.

**Historical B13/P0-25, 12 December state:** [SCIM mutation contract](B13_SCIM_MUTATION_CONTRACT.md) now composes user/group CRUD, membership/default mappings, sessions, sync logs and real-user audits into one checked tenant transaction. Before-change PG16 probes reproduced partial PATCH and false group success; retained positive controls pass. Core CRUD runs in both modes; fault/skipped-write rollback, quota/admin/foreign-reference controls, concurrent membership and lock-wait permission recheck are tested. **341 unit files / 4,080 tests**, TypeScript/full lint and focused PG16 pass. Expanded ID-only audit exits **0** for tested boundaries; historical producer remains **B07 only (exit 2)**. P0 release incomplete; P1 not started. No normal-dev/VPS/schema/env/provider/website change. Next: remaining key-administration/rotation/shared-effect review; no new service authority is approved.

**Historical B12/P0-24, 12 December state:** [delegated API-key/SCIM boundary](B12_DELEGATED_API_KEY_CONTRACT.md) now verifies proof before saved-tenant feature reads, rejects malformed digests and preserves parent scope. All 18 v1/SCIM Users/Groups methods use temporary verified callbacks; last-used metadata uses exact ordinary scoped SQL. Real restricted/legacy handler/read/denial/actor/rotation/pool checks and **341 unit files / 4,076 tests**, TypeScript/full lint pass. Expanded ID-only audit exits **0** for tested boundaries; historical producer **2 for B07 only**. Existing per-key authorization/read-versus-write-owner policy retained. Full SCIM write atomicity, service permissions and release acceptance remain open. **P0 incomplete; P1 not started.** No production or website change. Next: remaining SCIM mutation/shared-effect review.

**Historical B10/P0-23, 12 December state:** [scoped communications worker](B10_COMMUNICATION_WORKER_CONTRACT.md) now uses bounded ID discovery, exact saved tenant/message/report rereads, cleared actor scope and short locked transactions. Deferrals persist; report recipient batches and status/delivery events are atomic locally, providers run outside transactions and effects start after commit. Real restricted/legacy races/rollback/pool checks and **341 unit files / 4,070 tests**, TypeScript/full lint pass. Expanded ID-only audit exits **0 / NO_BLOCKERS_IN_TESTED_BOUNDARIES**; historical producer exits **2 for B07 only**. This resolves the measured B10 boundary locally, not future SES uncertainty/D23 dispatch or whole-runtime release. No normal-dev/VPS/schema/env/website change. **P0 exit incomplete; P1 not started.** Next: remaining API-key/SCIM delegated-auth and shared-effect caller review.

**Historical B11/P0-22, 12 December state:** [existing inbound HMAC](B11_INBOUND_HMAC_CONTRACT.md) now has fixed exact credential discovery, verified target scope in both public lead/case handlers, strict digest format and decrypted admin test signing. Actual restricted/legacy validation/duplicate/module-gate, rotation/parent/concurrency/pool proofs pass; full new-record/file/idempotency-race/ingress certification remains open. **340 unit files / 4,062 tests**, type/full lint and focused PG16 pass. Expanded ID-only audit exits **2 for newly reproduced B10 worker deferral**; historical producer adds **B07**. B11 is locally resolved for the tested boundary; next B10. No normal-dev/VPS/schema/env/website change; P0 exit incomplete, P1 not started.

**Historical B09-D/P0-21, 12 December state:** [checked emergency controls](B09_EMERGENCY_CONTROL_CONTRACT.md) now use saved active operator rechecks, exact target transactions, serialized global lifetime and scoped best-effort notices. Both RLS modes, suspend/lift/dry-run, restore/dependents, rollback faults, revoked lock/lifecycle waits, finite pools, actual CLI and close-versus-add pass locally. Full unit **340 files / 4,058 tests**, type/full lint pass. Focused native mode and expanded ID-only fixture audit exit **0**; historical producer audit exits **2 for B07 only**. These are tested-boundary results, not whole-runtime release signoff. No normal-dev/VPS/schema/env/website change; P0 exit incomplete, P1 not started. Next: remaining communications worker/inbound-HMAC caller review, before any new service principal/operation approval.

**Historical B09-C/P0-20, 12 December state:** [fixed-purpose platform bootstrap](B09_PLATFORM_BOOTSTRAP_CONTRACT.md) now passes real setup/status handlers, unchanged token guard, same-client global password policy and atomic Role/User/PlatformAdmin. Both RLS modes, three faults, concurrent winner/queued-condition recheck, parent/stale settings and held owner/runtime pool checks pass. **340 unit files / 4,058 tests**, type/full lint and focused PG16 pass. Remaining B09 is now reproduced by emergency dry run (activated exit 2); historical adds B07. Emergency authority/notifications/global lifetime review recorded; next B09-D. No normal-dev/VPS/schema/env/website change; P0 exit incomplete, P1 not started.

**Historical B09-B/P0-19, 12 December state:** [checked tenant provisioning](B09_TENANT_PROVISIONING_CONTRACT.md) now covers saved active creator, the global creation password policy under RLS, exact generated target and all seeds/limits/module audit on one client. Actual handler, both RLS modes, failures/races/seed-wait revocation and trusted owner-script compatibility pass. **340 unit files / 4,057 tests**, type/full lint and focused PG16 pass. Expanded activated audit still exits 2 for B09, now reproduced by bootstrap; historical adds B07. No schema/env/normal-dev/VPS/website change. Next B09-C bootstrap/emergency; P0 exit incomplete, P1 not started.

**Historical B09-A/P0-18, 12 December state:** [checked platform module contract](B09_PLATFORM_MODULE_CONTRACT.md) now covers saved active actor/target, module/lifecycle/audit, atomic feature batches and locked access decisions. Actual scoped/legacy handlers, forged/revoked/inactive/deleted controls, races, SQL faults and owner CLI checks pass. **340 unit files / 4,054 tests**, type/full lint and focused PG16 pass. Remaining B09 provisioning still reproduces; bootstrap/emergency remain open; activated audit exits 2, historical adds B07. No schema/env/normal-dev/VPS/website change. Next B09-B; P0 exit incomplete, P1 not started.

**Historical B08/P0-17, 12 December continuation:** [password-write contract](B08_PASSWORD_WRITE_CONTRACT.md) implements saved-credential-proven transactions for reset consumption, expired continuation and self-service. User/history/token/session/tenant-audit share a client; real handler/concurrency/fault/pool/platform checks pass. 339 unit files / 4,052 tests, type/full lint and focused PG16 pass; expanded activated audit is B09 only, historical adds B07. No new migration/env/role/website/production change. Null-platform durable audit and wider auth/ingress/release gates remain open; next B09.

**Historical P0-16 continuation:** [system caller / credential-object matrix](SYSTEM_CALLER_PERMISSION_MATRIX.md), [source inventory](SYSTEM_CALLER_INVENTORY.md) and [fixture schema inventory](SCHEMA_PERMISSION_INVENTORY.md) are complete. Expanded audit newly reproduces B08 password writes and B09 platform transactions (activated exit 2; historical adds B07). Focused CI-equivalent check still passes. This slice changes audit tooling/docs only; next is B08, not global enforcement or service activation.

**For a new agent:** read the [current handoff](AGENT_HANDOFF.md) and [progress log](PROGRESS.md) first. This document supplies detailed implementation/evidence; P0 release exit remains open and P1 has not started.

**Date:** 11 December 2026. **Authority:** [approved specification](../Unnatify_Communications_Engineering_Spec.md). **Plan:** [Phase 0 audit](../COMMUNICATIONS_PHASE_0_AUDIT.md) and [traceability](TRACEABILITY.md).

The product owner approved starting P0 against the latest working files, including uncommitted work. The separately approved credit ledger/manual settlement decision remains A01. This change does not authorize production deployment, provider resource creation or live sends.

## 1. Delivered locally

| Finding | Implementation | Verification / limit |
|---|---|---|
| F01: explicit transactions could still use the owner pool under opt-in RLS | `src/lib/db/transaction.ts` and `query.ts` now share scoped transaction execution. When `ENFORCE_TENANT_RLS=true`, both use the runtime pool and require an explicit `TENANT_DATABASE_URL`. Missing context is overwritten with transaction-local empty settings, not inherited from pooled sessions | Unit tests and real PostgreSQL concurrent context/rollback checks. Global flag/configuration unchanged; existing system paths still need a reviewed credential transition before global enablement |
| F01: a restricted URL could actually point to an owner/privileged role | `src/lib/db/runtime-role.ts` checks effective role before scoped work: rejects superuser, BYPASSRLS, role/database administration, direct/inherited public table/schema ownership and membership in privileged roles. Missing metadata fails closed | Checks run inside each restricted transaction; no long-lived privilege cache. Additional catalog-query cost must be measured in the staging pool/latency budget |
| F01: independently scoped future tenant jobs | `withRestrictedTenantTransaction` requires a tenant and verified restricted connection even while global enforcement remains off | Foundation only; not a new service principal or permission system. Future job callers must authenticate/authorize before invoking it |
| F02: sender upsert could modify another tenant's global ID | Tenant/channel predicate on the conflict update, same-tenant/channel provider validation, and explicit address/ID conflict rejection | Existing address-based upsert and explicit IDs supported. Foreign IDs cannot redirect an update. Friendly API errors added to existing sender endpoint |
| F02: failed/concurrent saves could disrupt defaults | Advisory lock scoped to tenant/channel, validation/default reset/save in one SQL transaction; failure rolls everything back | Actual owner-pool attack and default rollback tested. Concurrent default saves leave one default for the tested channel; this does not retroactively certify all legacy sender data |
| F02: database allowed a sender/provider tenant or channel mismatch | New forward migration `0165_communication_sender_provider_ownership.sql`: composite provider key and sender/provider tenant+channel FK | `NOT VALID` avoids scanning/repairing existing references during upgrade but protects new/changed references. Applied/validated only in the disposable test database; existing development and production databases were not migrated |
| F03: ten-digit suffix comparison could authorize another country | `record-contacts.ts` uses existing shared phone parser/E.164 keys and tenant default country; punctuation, trunk prefixes and `+code-number` remain supported | Tests cover international suffix collisions, valid shorter numbers, national input/default changes and invalid inputs. No phone-data backfill or email-normalization migration in this change |
| F03: opportunity sends bypassed lead contact masking/scope | Linked lead contacts now come from the same scoped/masked reader used by direct lead sends | An inaccessible lead/hidden contact contributes no usable address. This intentionally prevents sends that previously relied on raw hidden contact fields |
| A03 / B04: usage/trial effects escaped their tenant transaction | Strict internal `crm.platform_admin_notification.requested` v1 in existing DomainEventOutbox, same-client quota/marker/notices/intent, standalone queue transaction, private fenced platform delivery/ack and bounded worker retries; migration 0166 partial indexes | Real PG16 rollback/commit/ack faults, finite held pools, competing/stale workers, payload/recipient/rearm/scoped-trial checks pass; B04 reproduction resolved. B05 headless discovery/B06 privileges, future-service permissions and load/release remain open |
| B05: headless restricted trial discovery saw no due rows | Fixed CRM-only saved-ID/tenant/module metadata lookup, cap 200/stable due ordering; exact saved-ID/non-core reread under existing tenant lock and A03 atomic effects | Two-tenant/headless/concurrent warning-expiry, locked extension/conversion/deletion/replacement, re-warning, actual pause/dependent audit/intent-fault rollback and foreign/parent scope checks pass. No new migration/principal; inline dispatch/default-enabled policy still separate |
| B06: callable owner-privileged SQL helpers bypassed RLS | Forward 0167: eight unused legacy helpers become invokers with non-owner/PUBLIC/group/grant-chain EXECUTE revoked; active category helper retains ACL and uses caller RLS. Qualified runtime guard rejects callable public-schema definers | Real native own/foreign/null, owner and controlled-regrant RLS, group-chain/default/temporary-object checks plus 21-check status smoke pass. No new actual role/default-ACL policy; normal-dev/VPS migration and broader system/service/release gates remain open |
| Toolchain discrepancy | `packageManager` aligned to npm 11.21.3, within existing npm 11 engines | No application dependency/framework added; lockfile declaration check retained |
| Repeatable PostgreSQL integration proof | `scripts/communications-p0-isolation-check.ts --run`; new PostgreSQL 16 CI step | Creates its own random database/roles, applies real bootstrap/migrations, tests owner and restricted paths, then removes them. Refuses non-loopback URLs and production mode. Never run it against a production host as a capacity test |
| A02 / B07: raw notification text on the shared database channel | ID-aware authorized reader, bounded/coalesced shared listener, SSE resynchronization/cleanup and a separate phase-two producer SQL file; existing browser/UI contract retained | Legacy and activated producers verified on real PostgreSQL 16, including tenant/platform scope and reconnect. SQL cutover is outside automatic migrations and was applied only to the generated fixture; see the reader-first rollout runbook |
| B01: tenant policy silently lost before auth context entry | Separate subject-bound pre-auth policy reader; login/post-MFA/session/reset-rule callers use the saved user/tenant. Ordinary resolver stays scoped. MFA user/role override read explicitly bound and foreign-role links fail closed | `auth-policy-check.ts` runs in the existing disposable harness/CI command. Both RLS modes, precedence, invalid subjects, MFA/session/reset-strength/network checks pass locally; full auth-write/HTTP-flow transition remains open. No new migration, flag or production change |
| B02: user writes lost actor/tenant and nested seat warnings used extra connections | Internal temporary actor/target scope, active platform membership check, shared transaction/client for references/phone/seats/DML; post-transaction committed-usage warning checks. User/partner/SCIM callers thread verified actor; inactive provisioning avoids a temporary active seat; SCIM reuses existing API-key owner writer | Real PG16 checks on two runtime connections cover scope/references/target defaults, concurrent create/reactivation/partner caps, rollback, tenant notices, session/audit effects and real SCIM audit User FK. No generic null-transaction change, new migration, framework or production grant/flag |

The existing RLS-off pool behavior remains unchanged. No production credential, global RLS flag, Compose/Caddy route, provider setting, SMS/voice connector or website file was changed. Existing audit findings about retries, dispatch policy and SES/WhatsApp remain open for their planned phases.

### Migration deployment review

Migration **0165** adds an index on the provider configuration table, not a large outbox-table index. It uses local lock/statement timeouts and makes no automatic legacy data repair. Still review actual table size/locks and back up before an approved deployment. Correct existing references remain compatible with the previous application image.

**0166** additionally adds two partial indexes on DomainEventOutbox for the approved internal alert type/version only: due rows and last-attempt ordering. Exact query-plan checks with 20,000 unrelated fixture events use the partial due index. Five-second lock and thirty-second statement timeouts bound the transactional DDL. Index construction can lock writes; production table size/lock budgets must be reviewed before a separately authorized migration. No existing table/RLS/grant or payload-trigger definition changes. Both 0165 and 0166 remain unapplied by this work outside generated fixtures.

**0167** changes nine saved functions, not tables/data: non-owner execution is removed from eight unused repository helpers; the required category helper remains callable under caller RLS. All are invokers with fixed paths; owners/signatures retained. Actual production function signatures/ACLs/external SQL consumers must be reviewed before applying it; missing expected legacy signatures abort the migration. Database/creator default ACLs and historical migrations are untouched. Applied only in generated tests; see [function compatibility/release plan](B06_FUNCTION_PERMISSION_PLAN.md).

Read-only legacy-reference diagnostic, to run with authorized database access before eventual validation:

```sql
SELECT count(*) AS invalid_sender_provider_references
FROM "SenderIdentity" s
LEFT JOIN "CommunicationProviderConfig" p
  ON p.id = s."providerConfigId"
 AND p."tenantId" = s."tenantId"
 AND p.channel = s.channel
WHERE s."providerConfigId" IS NOT NULL AND p.id IS NULL;
```

Any nonzero result needs explicit ownership review. Do not silently pick another provider, delete sender history or set verification flags. Constraint validation on production is a separate approved operation after the diagnostic is resolved. Wider outbox/event/template tenant composite constraints remain in the P1/P2 schema plan.

## 2. P1 execution contract defined by P0

This section defines boundaries/invariants for subsequent implementation. It does **not** introduce a service, package, executable queue, new API or state migration now. All 23 decisions remain mandatory. The final contract schemas/migration IDs will be versioned with the P1 implementation.

### Ownership and packaging

- CRM remains the authority for authentication, actions, record/field scope, entitlements, consent, approvals, billing authorization, files, activities, reporting, notifications and workflows.
- The service owns provider execution, durable ingest, attempts/acceptance reconciliation and campaign execution against CRM-authorized intents. It does not have a second user database or import the full Next.js application graph.
- Keep the proposed small `packages/communication-contracts` and independent `apps/communications` package/build boundary. Do not add npm workspaces/Turborepo/NestJS/Prisma merely to share types; choose explicit local package resolution compatible with both existing builds when P1 lands.
- Keep `CommunicationOutbox` as the canonical business message/intent. Attempts, immutable content, events, runs and financial references extend it. Separate domain-event outbox and webhook-inbox rows have delivery/effect responsibilities, not competing canonical message identities.

### Trusted request and job envelopes

| Boundary | Required contract |
|---|---|
| Browser/API → CRM | Tenant derived from authenticated session/scoped API key. Request includes request idempotency key, channel, business category/purpose, permitted recipient/entity refs, authorized sender/template/content and optional schedule/expiry. Body cannot assign tenant, platform auth purpose, provider ownership, credit exemption, approver identity or safety bypass |
| CRM → durable intent | Store authenticated actor/principal reference and policy/version evidence, related entity/recipient, request content hash, immutable approved template/routing/price references, schedule/expiry and trace/causation IDs. Initial reserve and intent write share a transaction |
| Durable dispatcher → service job | Versioned envelope with intent/event ID, tenant or explicit platform scope, opaque trusted principal reference, causation/correlation IDs, enqueue time and schema version. Queue payload contains references, not provider secrets, raw reset tokens or customer documents |
| Service → internal CRM operation | Authenticated peer identity with dedicated key/audience, short expiry, tenant/job/intent scope, request method/path/body binding and replay protection. Existing cryptographic/internal-route conventions may be reused; voice-bot secret/session JWTs may not be reused as the communication credential |
| Provider → event inbox | Resolve account/region/connection from trusted subscription or authenticated endpoint mapping. Preserve original provider timestamp separately from ingestion time; durable transport/event dedupe and provenance. Payload tenant IDs never authorize routing |
| CRM/service → UI | Authorized summaries and opaque message/file/record IDs. Content/events/realtime/files independently enforce record/field permissions. Stable public errors; credentials/tracking tokens/raw provider requests stay out of responses/logs |

Platform authentication/system execution uses an explicitly separate scope and short-lived sensitive payload handling; it is not modeled as a null-tenant business send. Preserve current token purpose, one-time/expiry/session semantics. Business feature disable does not grant a workaround through the platform scope.

### Dispatch and idempotency invariants

1. Authorize platform safety, tenant active/entitlement/trial, tenant configuration, actual provider capability, principal/action, record/field scope, consent/suppression, immutable approval and sender/routing, then budget/credit/expiry. Recheck current eligibility immediately before dispatch. A stored snapshot must not launder permissions that were revoked after approval.
2. A caller idempotency key identifies the same authorized request/recipient operation. Persist the key and content hash with a tenant-scoped unique constraint; repeat with a different request fails. Campaign occurrences and recipient/channel allocations get separate stable run/recipient keys. Internal retries never create a new billable business intent.
3. Claim a bounded lease and persist an attempt before the network call. Never hold the financial SQL transaction open around provider I/O. Ensure only one dispatcher generation owns a message during cutover.
4. Provider acceptance captures the recipient's liability exactly once. A known pre-acceptance rejection/cancellation can release it. Timeout after possible transmission or crash before acceptance commit becomes `UNKNOWN_ACCEPTANCE`; reservation stays held for correlation/reconciliation/manual resolution. Never blind resend/fallback or promise exactly-once external delivery.
5. Retry only proven transient pre-acceptance failures, with bounded backoff/jitter/retry-after/expiry. Auth messages cannot outlive their underlying token validity. Paused/suspended/expired work cannot be sent just because Redis retries a job.
6. Commit verified provider inbox/event plus projection and downstream-effect outbox before acknowledging SQS/webhook durable intake. Each consumer has its own idempotency key. Unexpected/unmatched events remain quarantined/reconcilable without assigning them to an arbitrary record.
7. Transport redelivery is not a new open/click. Genuine repeated engagement must remain countable. Use provider/transport event identity and provenance, not only message ID + event type. Where an adapter has ambiguous event identity, document its counting limitations and prevent duplicate business effects.
8. Delivery and engagement are independent projections; later/older events cannot erase delivery or regress latest occurrence. Preserve created/accepted/sent timestamps. Timeline sort uses monotonic latest-event time plus stable tie-breaker.
9. Fallback requires explicit confirmed failure and independent destination-channel consent, sender/record/action permissions, budget/frequency and capability. Unknown acceptance, absent read/open or platform abuse suspension cannot trigger fallback.
10. Current legacy states/worker behavior stay unchanged until the P1 additive lifecycle/cutover is implemented and tested. Defining `UNKNOWN_ACCEPTANCE` here does not claim it already exists in the database.

### Content, files and credits

Snapshots must preserve the exact CRM-rendered personalized subject/body, added footer, relevant headers/template version/components and attachment manifest before submission; do not reconstruct old content from current templates. Provider-applied tracking transformations need documented provenance. Modal preview is sanitized/sandboxed and must not load tracking pixels, submit forms, run scripts or emit tracking clicks. Expired/missing historical content is explicitly unavailable.

Reuse `FileObject` and permission-checked storage operations. Object storage/scanner/quarantine/byte validation are real prerequisites for enabling communication attachments, media and scalable archive. Existing general file limits do not become global communication limits. Platform bounds, retention defaults, storage targets and scanner resource budget require actual configuration; no unbounded VPS fallback.

The approved financial extension uses integer minor units/decimal quantities, explicit currencies and immutable effective price versions. Intent/reservation commit atomically; accepted-recipient capture once; holds survive quota refresh and uncertain acceptance. Release/expiry/adjustment/settlement history is append-only. Customer-owned SES/WhatsApp provider charges are not deducted as platform-managed credits. Platform auth cost is metered separately and is not a tenant business credit. Prices/refund/tax/expiry/carryover defaults remain G06 inputs, not implied by P0.

### Queues and provider budgets

The six required workloads are authentication, interactive, transactional, campaign, provider events and provisioning. Keep their registry/prefix/health visible; existing CRM and website queue names must remain independent. Durable SQL recovers missing Redis jobs. Fairness must select bounded tenant work, not merely put a concurrency cap on a long FIFO backlog. Reserve actual SES quota/rate for auth; distinct queue names alone do not reserve provider capacity.

Keep sends, events and provisioning separately bounded. Resource/pool/worker limits require measured VPS headroom, PostgreSQL total connection budget, Redis no-eviction evidence and SES rolling 24-hour/account quota. Liveness should not restart healthy processes solely because a provider is down. Readiness/health and queue age make a dependency outage visible. No throughput or RAM sizing is certified yet.

## 3. Restricted-role rollout boundary and remaining review

The new helper is a safe opt-in path; it does not complete migration of the entire CRM from owner credentials. Do not set `ENFORCE_TENANT_RLS=true` on an existing deployment just because its unit tests pass.

| Existing path class | Examples inspected | Required disposition before global switch/service activation |
|---|---|---|
| Normal tenant request/query/transaction | Record reads/writes and sender configuration | Verified non-owner runtime role and local context; application record/field/action checks still required on top of RLS |
| Pre-auth identity/session lookup | `auth-admin-postgres.ts`, `auth.ts`, `mfa.ts` and reset/session helpers | Narrow reviewed pre-auth operations; cannot depend on a logged-in tenant. No broad owner credentials in the communication container |
| Platform cross-tenant transactions | `withTransaction(null, ...)` in module entitlements, auth/admin repository and related platform paths | Explicit authenticated platform operation/limited grants or reviewed restricted database entry point. They deliberately do not inherit a tenant to make an operation succeed |
| Legacy communication cross-tenant discovery | `processCommunicationOutbox`, suppression expiry, receipt connector discovery and remaining `*AsSystem` calls in `communications.ts` | Separate bounded trusted discovery from per-tenant execution. Preserve legacy worker ownership until cutover; these paths are not certified for the new service |
| Existing system SQL helpers | `queryAsSystem`/`executeAsSystem`, privileged-action resolution and other scheduled jobs | Review against current inventory and allowed caller; no blanket replacement of every system call with a new bypass role |
| Database functions and inherited privileges | Public schema functions, SECURITY DEFINER routines and PUBLIC EXECUTE grants | Inventory/restrict callable entry points and security-definer search paths/grants before granting the service access. Table-only grants and a non-BYPASSRLS flag alone do not prove least privilege |
| Realtime/report/file consumers | Existing user-scoped SSE, reports/exports, signed downloads | Test scope revalidation/reconnect and least-privilege credentials across these paths before global enforcement |

The new temporary-database test demonstrates specific sender/context boundaries; it does not certify every API/table/function or prove full T01. Broader ownership constraints, explicit system-path transition and production credentials remain visible P0/P1 gates. No owner credential was rotated and no broad production role provisioning script was run.

**11 December follow-up:** [runtime permission review](RUNTIME_PERMISSION_REVIEW.md) rechecks the existing WP07 classifications and adds optional real-schema `--audit-boundaries` probes. Six blockers were initially reproduced. After the owner approved A02, the ID-aware reader and separate producer activation passed real PostgreSQL 16 tests: B07 is closed only in the activated fixture, and five blockers remain. The wider audit still intentionally exits 2. The role-attribute guard does not certify every callable function/channel. See [notification implementation and two-step rollout](NOTIFICATION_ID_ROLLOUT.md); no global flag, production credential or existing development/VPS trigger was changed.

**Subsequent B01 progress, 11 December:** the auth-specific policy reader and callers pass real PostgreSQL 16 checks; the activated audit has **four** findings (B02/B04/B05/B06), while the historical producer adds B07. The ordinary scoped policy reader is retained. The new auth fixture is part of the existing harness, without a new CI flag. [B01 implementation and limits](RUNTIME_PERMISSION_REVIEW.md#b01-local-remediation-subject-bound-authentication-policy) distinguish policy-read completion from the remaining shared auth-write/platform/worker transition.

**Subsequent B02 progress, 11 December:** tested user-management context/seats now pass. Activated audit has **three** findings (B04/B05/B06); historical producer adds B07. See [B02 implementation and limits](RUNTIME_PERMISSION_REVIEW.md#b02-local-remediation-user-actor-transaction-scope-and-seats). Core user mutations remain scoped, platform targeting rechecks membership, and the existing API-key actor resolver supplies a real audit user for SCIM. B04 shared notification/audit context is next.

## 4. Verification and phase status

Verification completed on 11 December 2026 against the current working files. Existing independent website code/build/deployment was not changed or tested as part of this patch.

| Gate | Status |
|---|---|
| Working-tree baseline preserved | Initial hashes compared with final files: only intended P0 code/test/tooling/docs paths changed; original specification and website unchanged |
| New unit regressions and full unit suite | Latest B06: **339 files / 4,048 tests passed** under Node 24. Earlier B01: 332 / 3,984; A02: 331 / 3,969. Existing auth/RBAC, user/SCIM/partner, messaging/workflow/notification/file regressions remain passing |
| TypeScript | Latest B06 `tsc --noEmit --incremental false` passed; temporary production build typecheck passed as well |
| Lint | Latest B06 full CRM `eslint src tests scripts` passed; final touched-source/fixture lint and whitespace checks passed |
| Lockfile/env checks | Both passed; all 50 detected settings documented. Missing documentation for the existing development-only admin-MFA waiver was added as a commented example; production ignores that waiver |
| Full bootstrap/migration and real PostgreSQL isolation | Passed on local PostgreSQL 17 and subsequently on a separate temporary PostgreSQL **16.14** cluster with Node **24.24.0**, real bootstrap/migrations including 0165/0166/0167 and the same integration harness. Valid/invalid provider binding, inherited privilege rejection, concurrent tenant/default execution, poisoned sessions on both pool connections and rollback tested. This closes the targeted major-version check, not full T01 or remote CI; PostgreSQL 16 CI run remains pending |
| Wider auth/platform/worker/realtime boundary review | Initial six findings; tested B01/B02/B04/B05/B06 now pass. Activated audit exits 0 with no findings in tested boundaries; historical mode rerun, exit 2 for B07 only. Every harness run includes auth-policy/user-management/shared-writer/usage-context/platform-alert/headless-trial/function-permission checks; CI uses the unchanged notification flag command. Remote CI still pending |
| Temporary fixture cleanup | Integration command exited successfully after removing its generated database and roles; SQL-only harness disables Redis in its own process and never sends provider requests |
| Production build | Latest B02 temporary source-copy webpack build, typecheck and 424 static pages passed under Node 24; prior clean dependencies match dependency declarations/lockfile. Existing optional BullMQ/Valkey warning. Symlinked temporary dependencies also cause 27 outside-root tracing exclusions: this is compile evidence, not a verified standalone/Docker bundle. Checkout `.next`, env files and website untouched |
| Existing development/production migration | Not run; 0165/0166/0167 intentionally pending outside disposable test databases |
| Notification producer cutover | `deploy/vps/sql/notifications-id-payload.sql` is a deliberate second step outside migrations, tested only in the generated database. Reader-first release and reader-compatible rollback required; no new environment variables |
| VPS capacity, actual roles/configuration and deployed baseline | Operator supplied preliminary resources, web-runtime privileges, VPS checkout HEAD and clean Git status on 11 December 2026; see below. Web connects as a superuser/BYPASSRLS role with enforcement off and no restricted URL. G01 remains blocked; running image provenance, worker/realtime/service credentials and peak-load evidence remain pending |
| Staging data/object/key restore and rollback | Operator has local development/production only, reports demo tenants/data only and no backups. Local PostgreSQL 16 generated-demo dump/restore passed content checks across all 272 public tables, migration compatibility and restored sender RLS. This is fixture recovery evidence only; actual VPS baseline backup, private objects/keys, cross-cluster role recovery and application rollback remain pending |
| Provider setup, live sending, new feature activation | Not performed or enabled |

Recorded A02 evidence logs (historical, outside the repository): `/tmp/comm-p0-notifications-full-unit.log`, `/tmp/comm-p0-notifications-full-lint.log`, `/tmp/comm-p0-notifications-types.log`, `/tmp/comm-p0-notifications-build.log`, `/tmp/comm-p0-pg16-notification-ci.log`. The exact CI-equivalent notification integration command exited 0 on the temporary PostgreSQL 16 cluster; an additional combined wider-audit run exited 2 for the remaining five blockers. The CLI check now also covers suspended tenants, read/deleted notifications and revoked platform admins. Generated databases/roles remaining were zero and the cluster was removed. A hash comparison confirmed only the intended slice changed, preserving the approved specification, pre-existing deletion and unrelated working files.

Recorded B01 evidence logs (historical): `/tmp/comm-p0-b01-full-unit-final.log`, `/tmp/comm-p0-b01-types-final.log`, `/tmp/comm-p0-b01-lint.log`, `/tmp/comm-p0-b01-ci.log`, `/tmp/comm-p0-b01-boundaries-final.log`, `/tmp/comm-p0-b01-historical-producer.log`. Unit/type/lint and focused PG16 checks pass; wider activated/historical audits correctly return 2 for four/five findings respectively. Generated fixture resources were removed. Production build was not rerun during B01; the successful build above is prior A02 evidence. B02 actor/tenant transaction threading was next at that point.

Historical B02 evidence: `/tmp/comm-p0-b02-full-unit.log`, `/tmp/comm-p0-b02-types.log`, `/tmp/comm-p0-b02-lint.log`, `/tmp/comm-p0-b02-build.log`, `/tmp/comm-p0-b02-ci.log`, `/tmp/comm-p0-b02-after.log`, `/tmp/comm-p0-b02-historical-producer.log`. Unit/type/lint/compile and focused PG16 checks pass; activated/historical wider audits return 2 for three/four findings respectively. Generated DB/roles/clusters removed. Build dependency symlinks caused outside-root trace warnings; actual Docker/standalone startup is not certified. No normal dev/VPS changes; B04 is next.

**B04-A update, 11 December:** the [shared writer contract](NOTIFICATION_AUDIT_WRITE_CONTRACT.md) records implemented notification/audit APIs and remaining caller work. Ownership/preferences and SQL scope are checked at insertion; callers can pass their transaction, resolved pre-auth actors can establish tenant scope, and platform notices use a narrow saved-membership destination. Audit preserves real User FK/source and verifies target relation/platform membership. Current evidence: **335 files / 4,008 tests**, TypeScript/full CRM lint and PG16.14 harness passed; activated audit still reports B04/B05/B06. B04 now reproduces the actual remaining headless usage caller, not an expectation that raw input tenant should grant scope. Monthly/trial effects/client propagation and committed platform fan-out are next. No new grants/env/migration/provider/deployment; B02 compile is historical and B04-A build/Docker/standalone checks were not run. Logs: `/tmp/comm-p0-b04-full-unit.log`, `/tmp/comm-p0-b04-types.log`, `/tmp/comm-p0-b04-lint.log`, `/tmp/comm-p0-b04-ci.log`, `/tmp/comm-p0-b04-after.log`.

**Historical B04-B update, 11 December (P0-12; superseded by A03):** independent usage fixes now pass: optional resolved actor for headless seat checks, fail-closed missing/foreign context, and sequential reservation-client timezone/month reads. [Default real-schema usage check](../../scripts/lib/usage-context-check.ts) holds both runtime connections, reads uncommitted timezone configuration and rolls back unlimited reservations. **336 files / 4,015 tests**, type/full lint and focused PG16.14 pass. Activated audit remains B04/B05/B06: monthly counter rollback currently leaves two threshold markers/two tenant notices committed. [A03 durable platform-alert bridge](B04_PLATFORM_ALERT_OUTBOX_DESIGN.md) is a concrete pending design, not approved/implemented. No new event handler, registry, table/index/migration, normal-dev env/role/trigger or production change. Logs use `/tmp/comm-p0-b04b-*`; build and full HTTP/load/recovery gates remain open.

**Historical A03 update, 11 December (P0-13):** owner approved the concrete [bridge design](B04_PLATFORM_ALERT_OUTBOX_DESIGN.md). Strict event v1, atomic tenant producer and standalone queue wrapper, bounded/fenced private CRM delivery/ack, redacted retry and operational worker registry are implemented locally. Scoped trial effects share entitlement/lifecycle/audit transaction and recheck warning eligibility after lock; B05 discovery remains unchanged. **339 files / 4,041 tests**, type/full lint and focused PG16.14 pass. Activated wider audit exit **2**, only B05/B06. Native faults cover queue INSERT, acknowledgement exception/zero row and final delivery attempt; retry/rearm/recipient/payload/fairness/index checks and usage 22/lifecycle 30/health 18/session 6 CLI checks pass. Migration 0166 is fixture-applied only; 20k unrelated-row local plan uses the partial index. Logs `/tmp/comm-p0-a03-*`. No normal-dev/VPS/env/provider/website change, commit/push or deployment; build/Docker/standalone not rerun. Full system inventory/service grants/HTTP/SCIM/Redis-load/backup-recovery and P0 exit remain open. Next: B05, then B06. See [P0-13](PROGRESS.md#p0-13--11-december-2026-a03-transactional-alerts-and-durable-platform-delivery).

**Historical B05 update, 11 December (P0-14):** `processModuleTrials` now uses fixed metadata-only CRM owner discovery (200 saved IDs maximum, stable due ordering), then the existing tenant transaction/advisory lock, exact saved-ID/non-core reread and A03 atomic effects. The default [native B05 checks](../../scripts/lib/module-trial-check.ts) verify headless two-tenant processing, competing expiry/warning, core/future exclusion, locked extension/conversion/deletion/replacement, warning rearm, actual automation pause/dependent audit, intent-fault rollback and parent/foreign isolation. **339 files / 4,047 tests**, type/full lint and focused PG16.14 pass; activated wider audit exit 2 for **B06 only**. No new migration/env/dependency/grant outside the fixture, normal-dev/VPS/provider/website change or commit/push. Build/Docker/standalone, actual Redis/production-size plans/load, full HTTP/SCIM and real recovery remain open; D23 inline dispatch/default-enabled policy is not fixed by the scheduled job. Logs `/tmp/comm-p0-b05-*`; [P0-14](PROGRESS.md#p0-14--11-december-2026-b05-headless-trial-discovery-and-locked-races). Next: B06 function/caller/grant review.

**B06 current update, 11 December:** [function caller/permission plan](B06_FUNCTION_PERMISSION_PLAN.md), migration 0167 and qualified runtime guard implemented locally. Eight unused helpers deny non-owner execution and use invoker RLS even after a deliberate grant; active category lookup retains report/owner behavior under caller permissions. Native proofs cover all nine, group/grant-option-chain removal, owner/default ACL preservation on reapplication, temp category/catalog shadowing and future PUBLIC/inherited definer refusal. **339 files / 4,048 tests**, type/full lint and focused PG16.14 pass. Activated wider audit exits **0**, no findings in tested boundaries; historical mode exits **2**, B07 only. Lead-status smoke **21** checks plus existing usage/lifecycle/health/session checks pass. Initial generated grantor lacked schema USAGE; corrected fixture-only grant/cleanup before final passes. Migration 0167 is fixture-only; no normal-dev/VPS role/env/trigger/data, provider, website, commit/push/deployment change. Build/Docker/full HTTP/SCIM/load/recovery and broader system/service permission transition remain open. Logs `/tmp/comm-p0-b06-*`; [P0-15](PROGRESS.md#p0-15--11-december-2026-b06-function-permissions-and-runtime-guard). Next: refresh remaining system callers and future-service credential/table/function matrix.

**Phase boundary:** local P0 safeguards and execution contract are implemented; full P0 release exit is still pending system-path/credential transition review, production-major-version CI, actual capacity and restore evidence. Do not mark the Communications product ready or proceed to production activation from this document alone.

### Operator-supplied VPS resource snapshot

Received on 11 December 2026 from `/opt/unnatify-crm` on `srv1626934`; these are operator-pasted command results, not a direct server inspection. Capture time and representative traffic level were not provided.

| Resource | Observed |
|---|---|
| CPUs available (`nproc`) | 4 |
| Host memory (`free -h`) | 15 GiB total, 4.6 GiB used, 10 GiB available; no swap |
| Root/repository filesystem | Same `/dev/sda1`: 193 GB total, 45 GB used, 149 GB available, 24% used; not two separate disk allocations |
| Worker | 152 MiB, 6.31% CPU, 31 PIDs |
| CRM web | 287.8 MiB, 0.00% CPU, 11 PIDs |
| Independent Unnati Vidya web | 874.8 MiB, 0.00% CPU, 11 PIDs |
| Voice bot | 962.9 MiB, 0.18% CPU, 14 PIDs |
| Caddy | 16.48 MiB, 0.00% CPU, 11 PIDs |
| ML service | 822.2 MiB, 0.16% CPU, 24 PIDs |
| PostgreSQL | 277 MiB, 0.03% CPU, 19 PIDs |
| Redis | 27.69 MiB, 0.52% CPU, 7 PIDs |

The eight containers account for approximately 3.34 GiB of reported memory. Each reports the same 15.62 GiB memory ceiling; this is not evidence of a separately reserved budget per container. Host memory and container accounting differ, so size from available host memory plus measured peak behavior rather than subtracting container totals alone.

**Assessment:** this snapshot shows no immediate RAM/disk constraint for planning a small independently bounded communications service. It does not establish sustained CPU headroom, throughput, safe worker/pool limits or production readiness. Keep G02 partially open for representative peaks, inodes, PostgreSQL connections/locks, Redis memory policy/evictions, queue age and load/latency evidence. Define final service/provider budgets against those measurements before activation.

The operator offered to pause the voice bot because it will not be used for a while. It currently accounts for about 963 MiB; stopping it is unnecessary based on this snapshot. No service was stopped and no restart policy, environment, Compose configuration or website was changed. If later needed, disable voice-bot triggers/campaigns and confirm no active calls before an explicitly targeted stop; preserve its configuration/data and account for future Compose commands starting it again.

### Operator-supplied VPS database privilege evidence

Received on 11 December 2026 from the read-only `pg` connection check executed **inside the running web container**, using that container's `DATABASE_URL`:

| Check | Observed result |
|---|---|
| Database | `crm` |
| Effective connection role | `crm_app` |
| `rolsuper` | `true` |
| `rolbypassrls` | `true` |
| `ENFORCE_TENANT_RLS === "true"` | `false` (unset or another value also produces this result) |
| Nonempty `TENANT_DATABASE_URL` configured | `false` |

**F01/G01 is confirmed on production for this web connection, not merely inferred from local settings.** The role bypasses database RLS; application authentication, tenant predicates, record scope and field permissions still apply, but they do not supply an independent database isolation boundary. This evidence does not demonstrate a breach, prove table ownership or inspect every process/connection. Worker/realtime credentials, database grants/functions, actual deployed source and migration state still need verification. Local P0 tests are not evidence that P0 code has reached this VPS.

The repository's Compose configuration supplies web/worker with a shared environment file, and its example uses `crm_app` for both application and direct database connections. PostgreSQL initialization also receives `POSTGRES_USER`. These are relevant deployment patterns, not proof of every running role/setting. Do not demote `crm_app`, replace shared connection strings or enable RLS in place to address this result: migrations, pre-auth/platform operations, scheduled jobs, backup/restore and other databases may depend on the existing role.

Required transition, within the existing architecture:

1. Pin the actual deployed baseline and obtain a successful isolated restore/rollback before credential changes.
2. Inventory current owners, role memberships, grants, callable functions and process-specific connections, including the independently deployed website. Keep migration/administrative credentials outside the future communications container.
3. Provision and exercise a distinct non-owner, non-superuser, non-BYPASSRLS runtime identity on isolated staging, with reviewed grants/memberships and transaction-local tenant context. The local `assertRestrictedRuntimeRole` rejects a connection with the observed privileges; pointing `TENANT_DATABASE_URL` at `crm_app` would not satisfy it.
4. Resolve pre-auth/platform discovery, `*AsSystem`, realtime and background-job paths explicitly, using narrow authorized operations rather than a broadly privileged replacement. Test allow/deny behavior, concurrent tenants, connection reuse, notifications, integrations and restore compatibility on PostgreSQL 16.
5. Give the new service only its reviewed credentials/contracts; transition existing CRM processes incrementally after separate deployment approval and staging evidence. No global flag change is implied by adding the communications service. Test rollback without discarding ledger/message history or weakening the new service's tenant boundary.

No production privilege, role, connection string, RLS policy/flag, migration or container was changed while collecting this evidence. The current shared privileged connection is a release blocker for the specified isolated communications architecture; it is not a reason to perform an untested emergency role change.

### Operator-supplied VPS repository baseline

On 11 December 2026, `git rev-parse HEAD` in `/opt/unnatify-crm` returned `196c3e2609a249d1f73bbda5a93ecbb06ab0c6c2`. This matches the local repository HEAD and original audit commit baseline. The audit and P0 implementation were performed against additional local working-file changes, so matching HEAD does **not** establish matching source trees or prove those safeguards reached production.

The operator subsequently reported no output from `git status --short` in the same repository: the VPS checkout is clean as reported by Git. Ignored files such as deployment environment files are outside that check; no environment contents were requested or collected. The checkout-status evidence is complete for this snapshot.

Running web/worker image IDs and source provenance, applied migration compatibility and final committed CI remain pending. The inspected Dockerfile does not declare a source-revision label; an image tag or repository HEAD alone must not be treated as a verified image-to-source mapping. No pull, build, commit, push or deployment was performed for these checks.

### Local-only staging approach and executed PostgreSQL 16 check

The operator confirmed that only local development and the production VPS exist. A separate paid staging server is not assumed. Use a disposable **local** environment for database isolation, migration and restore rehearsal; the existing development database is not its restore target. This does not reproduce production Linux/container/network/load behavior or replace later image/provider/load verification.

Local inspection found Docker unavailable in the current shell, but Homebrew PostgreSQL **16.14** server/client tools already installed alongside PostgreSQL 17. The default shell `psql`/`pg_restore` are version 14, so the check explicitly selected `/opt/homebrew/opt/postgresql@16/bin` tools and the installed Node 24 executable. No packages, system services or development settings were changed.

**Executed on 11 December 2026:** initialized an owner-only temporary directory and independent PostgreSQL 16 cluster, bound to `127.0.0.1` on an unused port; supplied its URL only in child-process environment; ran `scripts/communications-p0-isolation-check.ts --run`. The harness applied the real bootstrap/migrations through 0165, ran its sender/provider/role/context/concurrency/rollback assertions and exited successfully. A final catalog check found **zero** generated harness databases and roles. The temporary server was stopped and its directory removed. Evidence log is outside the repository at `/tmp/comm-p0-pg16-isolation.log`. No existing development/VPS database or provider was accessed.

Remaining local staging checklist:

- [x] Establish an independent PostgreSQL 16 target and execute the targeted P0 real-schema isolation checks; clean up afterward.
- [x] Confirm backup/data situation: operator reports only demo tenants/demo data and **no available backups**. This is operator evidence, not an independent inventory of production data or credentials. No existing customer-data migration is assumed; a real production baseline backup is still required before deployment changes.
- [x] Rehearse generated demo database dump/restore into a new local database with checksum, all-public-table content comparisons, migration compatibility and restored sender RLS; see results below. This permits continued local engineering without requiring a production-data transfer.
- [ ] Before production changes, create/protect a baseline backup, verify an off-host copy and rehearse its recovery into an isolated target. Inventory/recreate role/grant equivalents and compare restored migration state. Never aim restore scripts at `crm_dev` or the live VPS database merely for testing.
- [ ] Keep restored provider credentials, webhook targets, automation/campaign work and scheduled jobs inert. Use separate local configuration and block provider egress before starting any restored application/worker; do not copy the production `.env` wholesale. Credential/key recovery tests must not print secrets or cause live sends.
- [ ] Restore corresponding private files/objects and verify authorized access, object checksums and encryption-key recovery; a database-only restore does not close G03/G07/T29.
- [ ] Rehearse the forward ownership migration and role transition against the restored schema/data, then test the existing auth/platform/tenant/worker/realtime paths and compatible prior application image. Retain accepted/unknown/financial history when those service states exist; they are not implemented or tested by P0 fixtures.
- [ ] Record backup timestamp/checksum, restore duration, redacted integrity/scope results, exact code/image/migration versions and cleanup/rollback result. Close only the scenarios actually exercised.

Existing VPS backup/restore scripts are useful reference material, but their Compose target is the production stack: even the random-database verification script uses its PostgreSQL container. They are **not** the local staging command. Do not run them on production merely to satisfy this local prerequisite. No production backup, transfer, restore or role change was performed during this check.

#### Generated-demo recovery results

Executed on 11 December 2026 against another disposable PostgreSQL **16.14** cluster, using Node **24.24.0** and the current working schema/bootstrap/migrations. Seeded two generated tenants, roles, users, inactive provider configurations and senders with `.invalid` addresses, without production data or provider secrets; no CRM app/worker was started. Used PostgreSQL 16 `pg_dump -Fc` and `pg_restore --no-owner --exit-on-error` into a fresh second database in that cluster.

| Check | Result |
|---|---|
| Dump integrity | SHA-256 `f24a7deaa5cc192afafa27cd2ce648e2e44aa7cf0fc2c87fd529f11cde5ea9ce`; unchanged before/after restore; 1,247,622 bytes |
| Public table content | Row counts and stable row-JSON fingerprints matched for **all 272 tables** |
| Nonempty tenant fixtures | Two tenants, two users and two senders preserved |
| Migration ledger/compatibility | 167 applied rows including base schema; existing `check-migrations-applied.js` passed against restored database |
| Restored tenant visibility | A separately granted non-owner/non-BYPASSRLS role saw exactly its tenant's one sender under each transaction-local tenant context |
| Sender/provider consistency | Zero references with mismatched/missing tenant/provider/channel binding |
| Fixture restore duration | 1.33 seconds for this tiny local fixture only; **not** a production RTO or performance estimate |
| Cleanup | Both databases, test roles, dump and temporary PostgreSQL cluster removed; existing development and production unchanged |

Detailed local evidence is outside the repository: `/tmp/comm-p0-pg16-demo-restore.json` and `/tmp/comm-p0-pg16-demo-restore.log`. Roles were already present in the same temporary cluster, so this does not prove role recovery on a new host. Private objects, encryption-key recovery, prior-image/application rollback, production backups/off-host durability and future accepted/unknown/credit states were not tested. G03/T29 remain partially open; demo-only production data does not waive deployment isolation or recovery requirements.

Local/CI reproduction with Node 24 and npm 11:

```bash
npm test
npx tsc --noEmit --incremental false
npm run lint:crm
npm run lockfile:check
npm run env:check
npx tsx scripts/communications-p0-isolation-check.ts --run
npx tsx scripts/communications-p0-isolation-check.ts --run --check-notification-ids
```

The integration commands require a loopback local/isolated-staging PostgreSQL admin connection for temporary databases/roles, plus `psql` and the repository bootstrap. They refuse `NODE_ENV=production` and do not require Redis/provider credentials. The notification flag applies the phase-two SQL only in its generated database. Neither command performs the separate demo dump/restore rehearsal described above. Full database smoke/API suites, Docker image/scan, provider integration, load and actual production backup/object/key restore are not claimed to have run in this slice. Do not use these checks or a global RLS switch as a VPS readiness shortcut.
