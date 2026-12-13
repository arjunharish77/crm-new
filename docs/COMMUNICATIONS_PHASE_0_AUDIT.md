# Communications: Phase 0 repository audit and implementation plan

**Start/resume here:** [detailed current handoff](communications-phase-0/AGENT_HANDOFF.md), [copyable next-agent prompt](communications-phase-0/NEXT_AGENT_PROMPT.md) and [progress log](communications-phase-0/PROGRESS.md). P0-27 (12 December 2026) refreshes documentation only; latest implementation remains B14/A04/P0-26. **Seven P0 work groups remain**, with acceptance evidence in [handoff section 8](communications-phase-0/AGENT_HANDOFF.md#8-p0-exit-and-later-phase-dependencies). P0 is incomplete and P1 has not started; no new application test or deployment result is implied by this refresh.

**B14/A04/P0-26, 12 December current state:** [atomic rotation and requester approval](communications-phase-0/B14_API_KEY_ROTATION_CONTRACT.md) now lock the saved key, recheck administrator authority and commit secret rotation/approval consumption/redacted audit together. Before PG16 audit reproduced concurrent returned-secret loss; positive controls now pass. Owner approved requester completion: approval leaves the key unchanged, and the original requester completes once through the existing UI. Both-mode SQL races/replay/stale/wrong-actor/rollback and **342 unit files / 4,091 tests**, TypeScript/full lint pass. Focused/expanded ID-only audit **0**; historical producer **2 / B07 only**. No migration/env/production/provider/website change. P0 incomplete/P1 not started. Remaining key CREATE/PATCH/revoke/shared-effect and release/service-permission gates remain open.

**Historical B13/P0-25, 12 December state:** [SCIM mutation contract](communications-phase-0/B13_SCIM_MUTATION_CONTRACT.md) now composes user/group CRUD, membership/default mappings, sessions, sync logs and real-user audits into one checked tenant transaction. Before-change PG16 probes reproduced partial PATCH and false group success; retained positive controls pass. Core CRUD runs in both modes; fault/skipped-write rollback, quota/admin/foreign-reference controls, concurrent membership and lock-wait permission recheck are tested. **341 unit files / 4,080 tests**, TypeScript/full lint and focused PG16 pass. Expanded ID-only audit exits **0** for tested boundaries; historical producer remains **B07 only (exit 2)**. P0 release incomplete; P1 not started. No normal-dev/VPS/schema/env/provider/website change. Next: remaining key-administration/rotation/shared-effect review; no new service authority is approved.

**Historical B12/P0-24, 12 December state:** [delegated API-key/SCIM boundary](communications-phase-0/B12_DELEGATED_API_KEY_CONTRACT.md) now verifies proof before saved-tenant feature reads, rejects malformed digests and preserves parent scope. All 18 v1/SCIM Users/Groups methods use temporary verified callbacks; last-used metadata uses exact ordinary scoped SQL. Real restricted/legacy handler/read/denial/actor/rotation/pool checks and **341 unit files / 4,076 tests**, TypeScript/full lint pass. Expanded ID-only audit exits **0** for tested boundaries; historical producer **2 for B07 only**. Existing per-key authorization/read-versus-write-owner policy retained. Full SCIM write atomicity, service permissions and release acceptance remain open. **P0 incomplete; P1 not started.** No production or website change. Next: remaining SCIM mutation/shared-effect review.

**Historical B10/P0-23, 12 December state:** [scoped communications worker](communications-phase-0/B10_COMMUNICATION_WORKER_CONTRACT.md) now uses bounded ID discovery, exact saved tenant/message/report rereads, cleared actor scope and short locked transactions. Deferrals persist; report recipient batches and status/delivery events are atomic locally, providers run outside transactions and effects start after commit. Real restricted/legacy races/rollback/pool checks and **341 unit files / 4,070 tests**, TypeScript/full lint pass. Expanded ID-only audit exits **0 / NO_BLOCKERS_IN_TESTED_BOUNDARIES**; historical producer exits **2 for B07 only**. This resolves the measured B10 boundary locally, not future SES uncertainty/D23 dispatch or whole-runtime release. No normal-dev/VPS/schema/env/website change. **P0 exit incomplete; P1 not started.** Next: remaining API-key/SCIM delegated-auth and shared-effect caller review.

**Historical B11/P0-22, 12 December state:** [existing inbound HMAC](communications-phase-0/B11_INBOUND_HMAC_CONTRACT.md) now has fixed exact credential discovery, verified target scope in both public lead/case handlers, strict digest format and decrypted admin test signing. Actual restricted/legacy validation/duplicate/module-gate, rotation/parent/concurrency/pool proofs pass; full new-record/file/idempotency-race/ingress certification remains open. **340 unit files / 4,062 tests**, type/full lint and focused PG16 pass. Expanded ID-only audit exits **2 for newly reproduced B10 worker deferral**; historical producer adds **B07**. B11 is locally resolved for the tested boundary; next B10. No normal-dev/VPS/schema/env/website change; P0 exit incomplete, P1 not started.

**Historical B09-D/P0-21, 12 December state:** [checked emergency controls](communications-phase-0/B09_EMERGENCY_CONTROL_CONTRACT.md) now use saved active operator rechecks, exact target transactions, serialized global lifetime and scoped best-effort notices. Both RLS modes, suspend/lift/dry-run, restore/dependents, rollback faults, revoked lock/lifecycle waits, finite pools, actual CLI and close-versus-add pass locally. Full unit **340 files / 4,058 tests**, type/full lint pass. Focused native mode and expanded ID-only fixture audit exit **0**; historical producer audit exits **2 for B07 only**. These are tested-boundary results, not whole-runtime release signoff. No normal-dev/VPS/schema/env/website change; P0 exit incomplete, P1 not started. Next: remaining communications worker/inbound-HMAC caller review, before any new service principal/operation approval.


**Historical B09-C/P0-20, 12 December state:** [fixed-purpose platform bootstrap](communications-phase-0/B09_PLATFORM_BOOTSTRAP_CONTRACT.md) now passes real setup/status handlers, unchanged token guard, same-client global password policy and atomic Role/User/PlatformAdmin. Both RLS modes, three faults, concurrent winner/queued-condition recheck, parent/stale settings and held owner/runtime pool checks pass. **340 unit files / 4,058 tests**, type/full lint and focused PG16 pass. Remaining B09 is now reproduced by emergency dry run (activated exit 2); historical adds B07. Emergency authority/notifications/global lifetime review recorded; next B09-D. No normal-dev/VPS/schema/env/website change; P0 exit incomplete, P1 not started.

**Historical B09-B/P0-19, 12 December state:** [checked tenant provisioning](communications-phase-0/B09_TENANT_PROVISIONING_CONTRACT.md) now covers saved active creator, the global creation password policy under RLS, exact generated target and all seeds/limits/module audit on one client. Actual handler, both RLS modes, failures/races/seed-wait revocation and trusted owner-script compatibility pass. **340 unit files / 4,057 tests**, type/full lint and focused PG16 pass. Expanded activated audit still exits 2 for B09, now reproduced by bootstrap; historical adds B07. No schema/env/normal-dev/VPS/website change. Next B09-C bootstrap/emergency; P0 exit incomplete, P1 not started.

**Historical 12 December P0-18 update:** [B09-A checked platform module operations](communications-phase-0/B09_PLATFORM_MODULE_CONTRACT.md) are implemented/tested locally: saved actor authority, exact target transaction, dependency/lifecycle/audit atomicity, full feature-flag batches and locked module-access decisions. Unit 340 / 4,054, type/full lint and focused PG16 pass. B09 remains open for provisioning/bootstrap/emergency; wider activated audit still exits 2 (historical also B07). No normal-dev/VPS/website changes or production activation. Next B09-B; P0 release exit incomplete.

**Start here for continuation:** [current agent handoff](communications-phase-0/AGENT_HANDOFF.md) and [dated progress log](communications-phase-0/PROGRESS.md). They distinguish local implementation, fixture verification and unperformed production activation. Update them after each meaningful Communications slice.

**Audit date:** 10 December 2026. **Original audit status:** audit and planning only; this report itself did not authorize implementation or production rollout. Subsequent owner-approved local P0 work is recorded in the dated updates and handoff; P0 release exit remains incomplete.

**Mandatory specification:** [Unnatify Communications Engineering Specification](Unnatify_Communications_Engineering_Spec.md), version 1.0, 9 December 2026. All 584 lines, all 23 approved decisions and all 30 acceptance scenarios were read. Specification SHA-256: `d0d1b45a96f110ab8c5a45d4ada193a554e3b3b50dd0e9e212b2509155bd36c6`.

**Working baseline:** branch `main`, HEAD `196c3e2609a249d1f73bbda5a93ecbb06ab0c6c2`, plus the substantial existing uncommitted working tree. This audit describes that working tree, not just HEAD and not the code deployed on the VPS. The specification's September commit and Next.js version are historical, not the current baseline.

**Companion:** [Decision, schema and acceptance traceability](communications-phase-0/TRACEABILITY.md). It maps D01–D23, specification sections and T01–T30 to reusable code, gaps, planned work and verification. Neither document changes the approved decisions.

**11 December implementation update:** the product owner approved starting P0 on the latest working tree. Scoped local safeguards, a forward ownership migration, regression coverage and the execution contract are now recorded in [P0 implementation and remaining gates](communications-phase-0/P0_IMPLEMENTATION.md). Findings below describe the original audit snapshot; use that progress record for current remediation status. No production activation is approved.

**11 December operator evidence update:** the VPS snapshot shows 4 CPUs, 10 GiB available RAM and 149 GB available disk. Preliminary resource headroom is established. A subsequent web-container check confirms database `crm`, runtime role `crm_app`, `rolsuper=true`, `rolbypassrls=true`, RLS enforcement not enabled and no restricted URL configured: F01/G01 is now a confirmed production web isolation blocker. Representative peak load, database/Redis budgets, other process credentials, deployed baseline and restore evidence remain open. See [resource evidence](communications-phase-0/P0_IMPLEMENTATION.md#operator-supplied-vps-resource-snapshot) and [database evidence/transition](communications-phase-0/P0_IMPLEMENTATION.md#operator-supplied-vps-database-privilege-evidence). No production service or privilege was changed.

**11 December permission-review update:** current source and isolated PostgreSQL 16 probes confirm six wider restricted-mode blockers, including callable privileged database functions and full-text shared database notification payloads. See [runtime permission review and proposed compatible realtime change](communications-phase-0/RUNTIME_PERMISSION_REVIEW.md). Existing auth/permission checks and sender/context tests remain intact; global RLS/service activation remains blocked. No realtime contract or production setting was changed.

**11 December A02 implementation update:** after discussing the design, the owner approved the local ID-only notification slice. A compatible reader, bounded recipient-authorized lookups, reconnect cleanup and separate phase-two trigger SQL now exist and passed real PostgreSQL 16 tests. The activated fixture no longer exposes raw notification content; five other permission blockers remain. See [two-step rollout](communications-phase-0/NOTIFICATION_ID_ROLLOUT.md). The activation is not wired into automatic migrations and was not applied to the VPS or existing development database.

**11 December B01 implementation update:** auth policy resolution now verifies the saved user/tenant before selecting tenant/global/default policy. Login, post-MFA, session and reset-rule consumers use the auth-only path; ordinary scoped policy reads remain. Real PostgreSQL 16 checks and 332 unit files / 3,984 tests pass; activated wider audit still has four blockers (B02/B04/B05/B06), with B07 additionally present under the historical producer. See [current handoff](communications-phase-0/AGENT_HANDOFF.md) and [B01 evidence/limits](communications-phase-0/RUNTIME_PERMISSION_REVIEW.md#b01-local-remediation-subject-bound-authentication-policy). No production activation/global RLS change or full auth/system-transition signoff follows.

**11 December B02 implementation update:** user creation/update/status/seat transactions now use verified actor/target context and one client for references, phone defaults and writes. Existing locks protect concurrent internal/partner seats; warnings run against committed usage outside the transaction. SCIM inactive provisioning and real API-key owner audit/source are covered. **334 files / 4,001 tests**, type/lint and local source-copy compile pass; real PG16 activated audit still has three findings (B04/B05/B06), historical producer adds B07. [B02 evidence/limits](communications-phase-0/RUNTIME_PERMISSION_REVIEW.md#b02-local-remediation-user-actor-transaction-scope-and-seats) and the handoff retain full transition, packaging/recovery and production gates. B04 is next; no production change.

**11 December B04-A implementation update:** shared notification/audit writers now support checked scope and caller-client reuse, resolved pre-auth actors and a narrow active platform-recipient destination. **335 files / 4,008 tests**, type/full lint and disposable PG16 checks pass. B04 caller scope/client/committed effects integration remains open; the current wider audit still reports B04/B05/B06. See [writer contract and next acceptance checklist](communications-phase-0/NOTIFICATION_AUDIT_WRITE_CONTRACT.md) and [current handoff](communications-phase-0/AGENT_HANDOFF.md). No production/migration/environment/website change or build/Docker certification.

**Historical 11 December B04-B update (P0-12):** resolved headless usage scope and supplied-client timezone/month reads now pass locally; **336 files / 4,015 tests**, type/full lint and focused PG16 checks. The current B04 probe confirms counter rollback but two committed monthly markers/two tenant notices, with B05/B06 also open. [A03 platform-alert bridge proposal](communications-phase-0/B04_PLATFORM_ALERT_OUTBOX_DESIGN.md) is awaiting owner review because the existing outbox table lacks an active application consumer and a new narrow cross-scope event/worker bridge is required. That contract, worker and any index/migration are unimplemented. No production or website change; [handoff](communications-phase-0/AGENT_HANDOFF.md) is current.


**Historical 11 December A03 update (P0-13):** owner approved the concrete new internal event/worker bridge. Usage and scoped trial effects now atomically persist tenant notices/intent; the private CRM bridge commits checked platform notifications and exact fenced acknowledgement together. **339 files / 4,041 tests**, type/full lint and focused PG16.14 pass. Activated wider audit now has **two findings, B05/B06**, exit 2; the B04 reproduction passes. [Approved contract and acceptance limits](communications-phase-0/B04_PLATFORM_ALERT_OUTBOX_DESIGN.md) and [P0-13](communications-phase-0/PROGRESS.md#p0-13--11-december-2026-a03-transactional-alerts-and-durable-platform-delivery) record implementation, fault/retry/recipient tests and fixture-only migration 0166. No production/env/provider/website change; B05 headless trial discovery is next. Wider service privileges/system callers, release/load/restore and P0 exit remain open.

**Historical 11 December B05 update (P0-14):** scheduled trial discovery now uses one fixed CRM metadata-only query (at most 200 saved IDs, stable due ordering), followed by the existing explicit tenant transaction/lock and exact saved-ID/non-core reread. Headless two-tenant/concurrent warning-expiry, locked extension/conversion/deletion/replacement, re-warning, actual pause/dependent lifecycle audit, intent-fault rollback and parent/foreign isolation pass. **339 files / 4,047 tests**, type/full lint and focused PG16.14 pass; activated wider audit has **one finding, B06**, exit 2. [Contract/evidence](communications-phase-0/RUNTIME_PERMISSION_REVIEW.md#b05-local-remediation-bounded-trial-discovery-and-locked-execution), [P0-14](communications-phase-0/PROGRESS.md#p0-14--11-december-2026-b05-headless-trial-discovery-and-locked-races) and [handoff](communications-phase-0/AGENT_HANDOFF.md) describe remaining limits. No new migration/env/provider/website/production change. Inline dispatch/default-enabled licensing, other system/service permissions, full CI/images/load/backup/recovery and P0 exit remain open. Next: B06 function/caller/grant review.

**Historical 11 December B06 update (P0-15):** nine-function permission review and forward migration 0167 implemented/tested locally. Eight unused legacy helpers deny non-owner execution and are invokers; the active status helper retains report/owner behavior under caller RLS. Qualified runtime guard rejects PUBLIC/inherited callable definers and ignores temporary catalog shadows. **339 files / 4,048 tests**, type/full lint and focused PG16.14 pass. Activated narrow audit exits **0**, no findings; historical-producer mode exits **2**, **B07 only**. [Function/caller/compatibility plan](communications-phase-0/B06_FUNCTION_PERMISSION_PLAN.md), [P0-15](communications-phase-0/PROGRESS.md#p0-15--11-december-2026-b06-function-permissions-and-runtime-guard) and [handoff](communications-phase-0/AGENT_HANDOFF.md) retain scope and failed-fixture correction. Migration 0167 is fixture-only; no actual default ACLs/roles/env/provider/website/production changes. Remaining system-caller/future-service permission matrix, full T01/HTTP/SCIM/CI/images/load/backup/recovery and P0 exit are still open. Next: those remaining local permission/transition prerequisites, not a production flag switch.

**11 December current update (P0-16):** [caller / principal-object matrix](communications-phase-0/SYSTEM_CALLER_PERMISSION_MATRIX.md), [source inventory](communications-phase-0/SYSTEM_CALLER_INVENTORY.md) and [fresh schema inventory](communications-phase-0/SCHEMA_PERMISSION_INVENTORY.md) complete the next review slice. 372 matched source sites/59 files; 272 tables/265 RLS/none forced, one sequence, 49 non-system invoker routines. New audit-only probes reproduce **B08 pre-auth password writes** and **B09 platform module null transaction**. Expanded activated audit exits 2 for B08/B09; historical producer adds B07. Focused CI-equivalent check exits 0; TypeScript/touched-tool lint and synthetic source-resolution checks pass. Prior B01–B07 remediations remain. No application behavior/migration/credential/production/website change; P0 exit incomplete. Next B08, then B09; future service identity/grants remain proposed and need concrete design review before implementation.

**12 December current update (B08/P0-17):** [password-write remediation](communications-phase-0/B08_PASSWORD_WRITE_CONTRACT.md) now passes real restricted/legacy mutation and POST-handler, replay/purpose, row-lock/concurrency, five SQL fault, held-pool and null-platform controls. User/password/history/reset/session/tenant-audit share a client. **339 files / 4,052 unit tests**, TypeScript/full lint and focused PG16.14 pass; expanded activated audit now reports **B09 only**, historical producer **B07/B09**, exit 2. Source inventory refreshed to 373 sites / 59 files. Existing JWT purpose/format/expiry and reset/no-auto-login remain; no schema/env/role/production/website change. Null-platform durable audit remains a separate architectural gap; full ingress/credential/release/restore gates stay open. Next B09 platform/provisioning/emergency transactions.

## 1. Conclusion

The existing CRM is a useful foundation, but it is **not ready to enable the specified Communications product**. Extend its current communication tables, activities, campaign engine, workflows, approvals, entitlements, reporting, storage metadata and notification transport. Do not build these again in the new service.

The largest missing pieces are the independent service, SES delivery and provisioning, durable provider-event ingestion, financial reservations/ledger, verified domains and sender permissions, complete historical-content handling, and official WhatsApp adapters/inbox. Existing delivery retries, dispatch eligibility, provider-event deduplication and permissive entitlement defaults conflict with the new requirements.

The immediate ordering is: security and runtime isolation → durable execution and storage contracts → SES/authentication canary → tenant email with policy and credits → advanced email → WhatsApp outbound → inbound/inbox/multichannel → complete recovery/load signoff. Do not begin with campaign UI or a drag/drop editor while send safety remains unresolved.

Phase 0's **repository audit deliverable is complete**. Phase 0's **engineering/release prerequisites are not complete**: VPS evidence, restricted-role integration tests, a staging restore, provider-account verification and capacity measurements remain gates. No claim of production readiness follows from passing unit tests.

## 2. Scope and evidence boundaries

Work performed: read repository instructions, manifests, relevant APIs/server/repository/UI code, migrations, CI, Compose/Caddy/deployment scripts and the full specification; query the local database's actual catalog and migration ledger without changing data; run local verification and consult primary provider documentation. UI observations are source inspection, not a new browser usability/accessibility certification.

This audit did not edit application code, configuration, migrations, credentials, provider resources or production databases. No emails/WhatsApp messages were sent. No VPS connection or deployment was performed. The independent `apps/unnatividya` website is outside implementation scope. Its shared infrastructure was inspected only to identify boundaries that must be preserved.

| Evidence | Observed result | Limit |
|---|---|---|
| Manifests and installed toolchain | Next.js 16.4.6, React 19.2.3, TypeScript, Node 24 target, Tailwind/Radix, `pg`, BullMQ/ioredis; no SES SDK or native Meta/Engati adapter | No migration to Laravel/Go/Rust, NestJS or Prisma is needed |
| Package layout | CRM root package plus independent website package; no root npm workspaces declaration | Proposed shared contracts/service paths require explicit packaging; do not convert the entire repository into a new monorepo framework |
| Lockfile check | `node scripts/check-lockfile.js`: passed | Toolchain metadata still says `packageManager: npm@10.8.2` while engines require npm 11; align in an approved implementation phase |
| Unit verification | Node 24 Vitest run: **327 files, 3,926 tests passed** | Existing suite; not the new T01–T30 integration suite |
| TypeScript | Node 24 `tsc --noEmit --incremental false`: passed | Existing checkout resolves some dependencies from the parent directory |
| Clean install and production build | Isolated temporary copy, Node 24/npm 11 `npm ci`, then `next build --webpack`: **passed** including build-time TypeScript and 424 static pages | Optional BullMQ `@valkey/valkey-glide` resolution warning. Initial copy using existing `node_modules` failed to resolve `undici`, which this checkout loads from its parent; clean installation resolved it. No application fix inferred or made |
| Actual local migrations | Compatibility checker passed: **165 SQL migration files**, matching applied checksums; ledger has **166 APPLIED** rows including base schema | Latest local migration `0164_telephony_call_updates.sql`; this is not VPS migration evidence |
| Actual local database | `crm_dev`, PostgreSQL **17.10 Homebrew**, `max_connections=100` | Compose/CI target PostgreSQL 16; test the deployment major version before release |
| Actual local isolation | Runtime connection resolves to a superuser/BYPASSRLS role; `ENFORCE_TENANT_RLS=false`; no `TENANT_DATABASE_URL` | Policies exist but cannot establish isolation under this owner connection; VPS role and settings unknown |
| Actual table catalog | **272** public base tables; **265** have RLS enabled, none forced; **263** have `tenantId`, **21** nullable | Nullable platform/auth/hybrid tables require classification, not a blanket NOT NULL migration |
| Local communication providers | No `CommunicationProviderConfig` rows | No live connector delivery/credentials were tested; says nothing about VPS configuration |
| Local storage/system email | Storage mode `local`; platform SMTP not configured locally | No production provider or object-store availability inferred |
| Deployment inspection | Existing Compose PostgreSQL 16, Redis 7, CRM web/worker, ML, voice bot, Caddy and independent website services | No communications service; host sizing, actual running image/version and network policies unverified |

Temporary raw test logs/catalog metadata were kept outside the repository; no credentials or customer records are included here. A passing audit should be reproducible on the eventual committed change set and its CI, not depend on those temporary files.

The build copy excluded environment files and the independent website; it used the committed-style manifest/lock plus current CRM source/config/public assets and a fresh dependency installation. The working checkout's `.next` and dependencies were not replaced. Docker image build, lint, full database smoke suite, HTTP API regression, browser tests, provider integration, load and restore drills were **not run in this audit**; several write data or require isolated infrastructure. They remain phase/CI release gates.

A final baseline hash comparison detected a concurrent change outside this audit: `src/components/bulk-actions/bulk-update-status-dialog.tsx` was removed from the working tree. It was not touched or restored by this audit. Verification results describe the snapshots taken for those checks; rerun CI on the final committed baseline after concurrent work is finished. The only files created by this audit are this report and its companion traceability document.

### Historical findings rechecked

- Pending MFA/password-change tokens are rejected by current `src/lib/server/auth.ts`. `tests/auth.test.ts` covers the two token purposes and normal/bearer resolution. Preserve these fixes; do not report the September defect as still open.
- User/role mutations now require tenant-admin authorization. `tests/user-role-admin-authorization.test.ts` exercises ordinary-user rejection and admin success. Feature-specific communication actions still need their own gates.
- Notification SSE now uses one shared PostgreSQL LISTEN connection per web process in `realtime-notifications.ts`, rather than one database connection per browser. Existing tests verify scoped fan-out. Recovery for already-connected subscribers after the listener fails still needs strengthening/testing.
- Communication credentials/webhook tokens are encrypted at rest; provider administration uses tenant-admin guards; record event reads check record visibility; generic outbound HTTP uses pinned-DNS SSRF protection and bounded responses. Reuse these improvements rather than replacing them with weaker examples.
- Templates already have version rows and approval transitions, and campaign content changes reset approval. Campaign launch already uses bounded batches, leases and transactional recipient-step deduplication. These are partial foundations, not absent implementations.

## 3. Actual architecture and reuse boundaries

### CRM remains the authority

`src/lib/server/auth.ts`, `module-access.ts`, `module-entitlements.ts`, `entitlements.ts`, API-key repositories, record scope and field permission helpers remain canonical. Users do not authenticate to a second application. Tenant context comes from verified sessions/API keys or a trusted, narrowly scoped service principal; never from a caller-supplied tenant ID alone.

The CRM continues to own recipients/entity links, policy, approvals, entitlements, credit authorization, activities, reports and workflows. The new independent TypeScript container executes provider work, durable event ingestion, campaign execution and reconciliation under those contracts. Avoid importing the entire Next.js/auth/UI module graph into its runtime.

Proposed directories from the specification are suitable **after approval of implementation**: `apps/communications` and a small `packages/communication-contracts`. Use existing TypeScript, Zod, `pg`, BullMQ, cryptographic primitives and UI components. Add only necessary provider SDK/storage/sanitization/scanning dependencies after review. A new web framework, ORM, identity provider, CRM contacts module, journey engine or global state framework is unnecessary.

### Reusable systems

| Existing system and code | Reuse | Required boundary/change |
|---|---|---|
| `src/lib/server/communications.ts`; existing `CommunicationOutbox` | Durable message intent, tenant/channel/provider/template references, scheduling and lease concepts | Extend this authoritative message record; do not introduce an unrelated second message/outbox source of truth |
| `src/lib/server/manual-messages.ts`, `record-contacts.ts`, `field-permissions.ts`, `record-scope.ts` | Record send authorization and field masking patterns | Correct recipient identity/masking gaps; generalize authorized recipients through adapters, not raw SQL bypass |
| `CommunicationTemplate`, template approval card and template APIs | Version rows, defaults, declared tokens, approval states | Immutable published content, concurrent version creation, system scope, HTML/design schema, provider bindings and capability-aware builders |
| `marketing-communications.ts`, existing audience batch repositories | Campaign status gates, audience/filter reuse, chunking, recipient-step transaction | Add run occurrences, frozen approved versions, budgets, address-level dedupe, recurring/A-B; retain existing campaigns |
| `automations-postgres.ts`, `marketing-journeys.ts` | Existing wait/branch/action/event engine and journey versions | One communication action contract with purpose, assigned principal, masking, event causation and idempotency; no duplicate journey builder |
| `approval-inbox.ts`, `privileged-actions.ts`, template/campaign domain approvals | Existing review inbox/dispatch, audit and approval patterns | Communication rule evaluation and immutable approval binding; do not force every content approval into privileged-action semantics |
| `activities-postgres.ts`, `record-feed.ts` | One queued-message activity and normal record timeline | Preserve original time; add latest-event projection/order, nested events and actual historical content modal |
| `notifications.ts`, `realtime-notifications.ts`, notifications SSE route | Existing preferences, notification bell and shared scoped transport | Record-authorized invalidations, reconnect/resync, notification rules/dedupe/cooldowns; routine opens must not create notification spam |
| `reporting-query.ts`, `inbuilt-reports.ts`, report rollups/schedules and dashboards | Dataset permissions, reporting UI, exports, schedules | Accepted/delivered/engagement cohorts, financial datasets, provenance/freshness and independent metric reconciliation |
| `usage-limits.ts`, usage tables, platform module controls and bundles | Usage screens, resource caps, 80/100% alerts, commercial access controls | Add approved financial ledger; existing monthly count is not money, prepaid credit or a reservation ledger |
| `src/lib/storage/file-storage.ts`, `FileObject`, signed URL/download guards | Private metadata IDs, local storage, quota/authorization patterns | Implement object store, real scanning/quarantine, content validation, legal holds and lifecycle; preserve existing callers |
| `safe-fetch.ts`, `outbound-request-guard.ts`, `inbound-webhooks.ts` | Pinned DNS, no redirects, time/body limits; authenticated inbound patterns | Provider-specific signatures, approved hosts, versioned declarative mappings and durable inbox; general lead-ingest webhook is not a WhatsApp adapter |
| `secret-encryption.ts`, `voice-bot-service.ts` | Existing AES-GCM and signed internal-request conventions | Credential references/versioned rotation/access audit and audience/job/tenant/replay scope; do not reuse voice-bot keys or session JWTs |
| `job-registry.ts`, `job-queue.ts`, `job-fairness.ts`, worker and dead-letter UI | Queue registry, worker operations, retries/dead-letter management | Separate six communication workloads; current heavy-job concurrency approximation is not weighted communication fairness |

### Deployment boundaries

`deploy/vps/docker-compose.yml` already separates data, edge, ML and voice-bot networks. Web/worker currently use a common image and broad `.env` injection. A communications container must have its own image version, restricted credentials, bounded connection pool, explicit private networks/egress, resources, graceful shutdown and independent liveness/readiness.

`deploy/vps/caddy/Caddyfile` blocks external `/api/internal/*`; preserve that protection. SES event consumption needs outbound SQS access, **not** a public SES webhook. Add only the required WhatsApp verification/receipt routes with signature-preserving body handling. Do not expose internal service, database, Redis or debugging ports.

The current Redis command enables AOF but does not explicitly configure maximum memory/no-eviction. Inspect actual runtime configuration and shared cache use before choosing a dedicated queue Redis instance or a proven no-eviction environment. Separate queue names alone do not reserve provider throughput or host memory.

`deploy/vps/scripts/deploy.sh` targets CRM web/worker and assumes a common CRM image version; it does not release a communications service. `backup-postgres.sh`, backup-age checks and isolated restore verification exist. **Do not reuse `backup-upgrade.sh` blindly:** it requires stopping website writers and includes the website database. A communications release must use a reviewed CRM/service-scoped backup/restore procedure without an incidental website shutdown. A successful old restore script run is not evidence of a current restore.

## 4. Blocking and material findings

“Source-confirmed” means inspected implementation; it does not mean a production exploit or live provider failure was executed. Severity refers to the new module's release, not an assertion that the current whole CRM is unusable.

| ID / priority | Finding and evidence | Required treatment |
|---|---|---|
| F01 / critical | Local owner/superuser bypasses RLS. `db/query.ts` uses scoped restricted transactions only with the opt-in flag; `db/transaction.ts` always opens `getPool()`, even when the flag is on. Communication FKs mostly reference global IDs without tenant composites | Establish separate migration/runtime/service roles and transaction-local scopes; audit explicit/system paths; real concurrent PostgreSQL tests. Do not simply switch the flag globally on production |
| F02 / critical | `upsertSenderIdentityForTenant` in `communications.ts` accepts `input.id` and uses `ON CONFLICT (id) DO UPDATE` without tenant ownership predicate. Under an owner/bypass connection, a foreign known ID can update/return a different tenant's sender. Static finding; not exploited | Tenant-scoped existence/ownership checks and guarded conflict update, tenant composite constraints and real two-tenant regression. Verify other upserts too; admin access to one tenant is not cross-tenant permission |
| F03 / high | `record-contacts.ts` compares only the last ten phone digits; international numbers sharing a suffix can match and valid shorter numbers are excluded. Its opportunity path reads linked lead contact fields directly rather than through the masked lead reader | Use shared full E.164 identity and authorized contact resolution; test country collisions, hidden fields, lead/opportunity scope and changed contacts before reuse |
| F04 / critical | Current stale `SENDING` lease recovery and broad send-error retry in `processCommunicationOutbox` cannot distinguish rejected sends from provider acceptance followed by timeout/crash. Final failure may trigger fallback | Durable attempts and `UNKNOWN_ACCEPTANCE`; provider correlation tags; hold reservations and reconcile/manual resolve; no blind resend/fallback. Network outside financial SQL transaction |
| F05 / critical | `queueCommunicationForTenant` checks suppression/consent/fatigue mainly at enqueue; dispatch does not implement the full current entitlement/approval/sender/record/credit/expiry chain | One shared, server-enforced policy path at enqueue and immediately before dispatch, with platform safety first; race/revocation tests and authorized worker principal |
| F06 / high | Current provider webhook dedupe is a select by tenant + provider message ID + event type. It races, misses connection/account scope and collapses legitimate repeated opens. Normal event occurrence uses ingestion time | Durable webhook inbox, transport/provider event identity, SQL uniqueness, provider and received timestamps, separate projections; transactional downstream effects before ack |
| F07 / high | Current event handling invokes workflow/NBA/app effects asynchronously after insert. There is no durable exactly-once side-effect handoff per consumer | Extend transactional outbox/inbox pattern, consumer idempotency and retry/replay audit. Do not claim exactly-once external provider delivery |
| F08 / high | No SES adapter, native SES tenant/domain ownership, configuration-set/resource reconciliation, SNS/SQS pipeline, regional quota/reputation controls or auth-throughput reservation | New provider/service capability with manual account setup and automated tenant reconciliation; all disabled until live staging proof |
| F09 / high | Sender `isVerified` is accepted from admin input; no verified domain or Reply-to ownership registry, per-user/team From permissions or versioned rule routing | Provider-backed verification and ownership, domain registry/account scope, restricted senders and deterministic routing. A checkbox is not DNS verification |
| F10 / high | No customer credit/price/subscription ledger. Monthly-message counters count at enqueue and exempt certain source names (including campaign tests); they do not reserve/capture/release money | Approved extension described in §5. Purpose/ownership-based billing, immutable price versions and exactly-once accepted-recipient capture; business tests cannot bypass controls |
| F11 / high | Existing activities are helpful but notes truncate body; timeline sorts by `createdAt`. Footer is appended at send time and absent from stored body. Current event panel is a flat refresh-driven event list | Exact personalized content snapshot, delivery vs engagement projections, stable latest-event keyset order, live invalidation and independent expand/modal actions; never reconstruct old content |
| F12 / high | Object-store methods throw `S3_STORAGE_DRIVER_NOT_CONFIGURED`; scan hook returns clean with `none-configured`. File policy uses extension-derived MIME and a general 25 MB cap | Implement adapter and real scanner/quarantine/byte validation; communication-specific configurable caps, private namespaces and restoration/retention proof. Do not change global file limits incidentally |
| F13 / high | Module defaults allow missing entitlements; TRIAL is considered enabled until expiry processing changes status. Role-module registry has no dedicated communications actions | Register new capabilities default-off/fail-closed, check trial timestamp inline and at dispatch, extend existing permission/module registries. Preserve legacy access through explicit migration |
| F14 / high | Campaign approval reset/batching exist, but no separate occurrence/run, frozen routing/template/audience/budget hash, stable randomized A/B buckets or complete recurring state machine | Extend existing engine. Existing recipient-step uniqueness is not recipient-address-per-run dedupe; complex journeys stay in current workflow engine |
| F15 / high | Marketing classification/unsubscribe depend on `sourceType`. Existing one-click headers/POST work for linked records and GET does not mutate, but URL uses the outbox ID directly; no signed scoped preference token/purpose model or external-recipient opt-out | Reuse working behavior, add scoped token/category/recipient projections and durable atomic opt-out; preserve old sent links during transition; integration test with restricted runtime role |
| F16 / high | Only SMTP and generic HTTP provider types are implemented. No official Meta/Engati lifecycle/capability model, native signatures, service window, conversations/assignments or handover | Stage official adapters then capability-gated inbound/inbox; legacy generic WhatsApp configuration is not proof of two-way support |
| F17 / high | Reputation report pattern-matches raw event names and divides event counts by sent counts using different time filters. No financial/provider acceptance reconciliation or full unsupported-metric semantics | Versioned normalized events, cohort definitions, distinct recipients and idempotent rollups; label estimates/N/A and actual account metrics separately |
| F18 / medium | Shared notification listener reconnects on a new subscription after failure, but does not itself restore all existing subscriptions. No message/activity invalidation or notification cooldown engine | Extend existing transport with recovery/resync and scoped subscription authorization, rather than separate WebSocket application |
| F19 / high | Generic outbound safety already pins DNS, but no immutable platform-approved connector definition/capability registry/egress allowlist exists for the new generic product. URL token callbacks are not Meta HMAC validation | Reuse safe fetch; add allowed hosts, no executable expressions, provider-specific auth/event maps and verified capabilities. Redact existing secret-bearing webhook paths in logs |
| F20 / medium | Email normalization lowercases the entire address in multiple current paths; the spec requires conservative local-part handling | Introduce an explicit versioned communication identity policy with migration collision report. Preserve existing opt-outs/aliases safely; never reactivate a recipient during normalization |
| F21 / release gate | No current VPS hardware/peak traffic, production roles/schema, AWS/Meta/Engati assets, off-host object restore or immutable deployed-version evidence available | Gather read-only evidence and controlled staging proof; do not guess capacity, regional feature availability, prices or production security from local settings |

## 5. Decisions, conflicts and prerequisites

### Decision confirmed during this audit

**A01 — Approved by product owner:** add a communications credit ledger and manual settlement screens in existing platform-admin and tenant usage areas, keeping partner invoices/payouts separate. The specification assumes customer billing exists; actual repository/schema inspection found only partner invoicing and usage controls. Build the missing domain extension, not a second general billing platform. Manual settlement is sufficient initially; no payment gateway is implied. Customer invoice/tax requirements must be specified before those documents are issued; partner invoice templates are not customer invoices.

**A02 — Approved local implementation, 11 December 2026:** publish opaque notification IDs and load recipient-authorized content through the existing CRM SSE system. Preserve the browser event/UI contract; deploy the compatible reader before a separately approved trigger cutover. No new realtime framework, automatic first-release producer migration, production activation or independent website change is implied. Implementation/acceptance/rollback are in the linked notification rollout runbook.

### Architectural treatments to approve with the implementation plan

| Topic | Recommended treatment | Approval/evidence boundary |
|---|---|---|
| Restricted execution vs legacy database access | Harden required scoped transactions/system-discovery paths first; separate service role with narrow table/function grants; stage CRM role transition and regression tests | No global RLS toggle or owner credential copied into service as a shortcut |
| SES-only target vs working legacy email | Inventory every CRM email caller/provider/queued message. Route new enabled email through SES after canary; never have two workers own the same message. Keep old accepted history and resolve uncertain/pending sends explicitly | Existing SMTP is not a permanent fallback. Temporary rollback transport needs explicit release approval. Website mail remains untouched; existing SMS/voice preserved |
| Service extraction vs CRM-owned policy | Shared small contracts and narrow internal APIs; durable intent references and service-scoped authorization. Extract only provider/execution code, not all CRM domain logic | No alternate user auth or duplicated approval/billing/activity engines |
| Proposed logical schema vs real existing names | Extend `CommunicationOutbox`, existing templates/events/senders/campaigns/consent/files first; introduce only absent domain tables | Final migration names/numbers allocated after checking concurrent repository work; never edit applied migrations |
| Security scope of platform/auth data | Explicit platform system context for auth and system templates; tenant business rows stay non-null scoped; trusted pre-auth flow cannot require a logged-in tenant | Existing global/hybrid auth tables do not become normal tenant business storage or blanket public service access |
| Provider capability uncertainty | Pin API versions, validate actual account capabilities, expose unsupported features as unavailable | Do not waive D17/D20: defer unsupported connector capabilities explicitly while supporting them where proven |
| Backup utility vs website independence | Targeted CRM/communications backup and isolated restore; account for shared DB/host resources without stopping the website | No blanket Compose restart, global down, shared DNS replacement or website deployment |

These are proposed implementation approaches, not permissions to change production. Other unspecified values are configuration decisions, not grounds to silently hardcode defaults.

### Inputs needed before the affected phase

| Gate | Required information/evidence | Owner / phase |
|---|---|---|
| G01 | Final committed baseline + green CI; actual VPS image/commit, migration compatibility, runtime role privileges and RLS flags | Engineering + operator / P0 |
| G02 | VPS CPU/RAM/disk/inodes, peak CRM traffic/latency/errors, PostgreSQL connections/locks, Redis maxmemory/policy/evictions, queue backlog | Operator / P0; choose pool/resource/queue budgets from measurements |
| G03 | Isolated PostgreSQL 16 staging target, off-host DB + file/object backup, encryption-key recovery procedure and successful restore/rollback rehearsal | Operator / P0 before rollout |
| G04 | AWS account/region and actual SES plan/production access/quota; native tenant API support, platform domains, DNS owner, AWS runtime/provision/event IAM separation | AWS administrator / P1 |
| G05 | Initial tenant domain, real From/Reply-to ownership, authorized test recipients, initial consent/migration policy | Product + tenant administrator / P2 |
| G06 | Approved currencies/prices, included/prepaid/postpaid rules, caps, expiry/carryover/refund policy, settlement/invoice requirements | Product/finance / P2; suggested tariff tables are not approved |
| G07 | Storage bucket/prefix/credentials, encryption and scanner, retention bounds/legal holds/offboarding and restored object proof | Operator + product / P0–P2; no unbounded VPS archive fallback |
| G08 | Default approval rules, role actions, notification thresholds, retention/attachment limits, consent purposes and tracking policy | Product / configure before relevant feature is enabled |
| G09 | Campaign forecast/bursts, recurrence/catch-up/DST policy, approved performance tolerances and attribution window | Product + operator / P3 and load gates |
| G10 | Customer Meta test WABA/phone/app/version/permissions; Engati plan, portal-generated API contracts/events/handover; approved generic-provider fixtures | Provider/tenant administrator / P4–P5 |

No credentials should be pasted into this document or chat. Use protected server configuration/credential storage. Ask product decisions individually when needed; do not require all later-phase inputs to approve this Phase 0 plan.

G02 is **partially evidenced** by the 11 December operator snapshot linked above. CPU count and current RAM/disk/container usage are known; remaining measurements are not waived by that headroom.

G01 is **partially evidenced and blocked**: the running web connection is confirmed superuser/BYPASSRLS, with no restricted connection configured. The required role transition must first be tested against existing system paths on isolated staging; do not enable the flag or demote the current role on production based on this audit. Other G01 baseline/schema/CI evidence remains pending.

The operator also confirmed VPS repository HEAD `196c3e2609a249d1f73bbda5a93ecbb06ab0c6c2`, matching the audit's commit baseline, and no output from `git status --short` (clean checkout; ignored environment files excluded). This does not establish that additional local working-file changes are deployed or prove running image provenance. See [repository evidence](communications-phase-0/P0_IMPLEMENTATION.md#operator-supplied-vps-repository-baseline); the deployment/CI gate remains open.

G03 environment clarification: the operator has local development and production VPS only. An independent local PostgreSQL **16.14** cluster has now passed the existing targeted P0 isolation harness under Node 24 and was removed afterward; no development or production database was used as a fixture target. See [local staging checklist and executed evidence](communications-phase-0/P0_IMPLEMENTATION.md#local-only-staging-approach-and-executed-postgresql-16-check). Actual backup/private-file/key restore, application rollback, full CI and production deployment verification remain open.

The operator subsequently confirmed demo tenants/data only and no backups. A separate generated-demo dump/restore rehearsal passed on local PostgreSQL 16, preserving row counts/content fingerprints across all 272 public tables, migration compatibility and tenant-scoped sender reads. [Recovery results and limits](communications-phase-0/P0_IMPLEMENTATION.md#generated-demo-recovery-results) are recorded; no production data was copied. Local work may continue with fixtures. A protected production baseline backup and recovery/rollback proof remain prerequisites for a later deployment, even while only demo data exists.

## 6. Dependency-aware phased checklist

Unchecked items are **planned, not implemented by this audit**. Each phase is reviewable independently. All applicable tests must pass before that feature is enabled; P6 is not a reason to postpone security or recovery tests until the end. See the companion matrix for exact T01–T30 assignment.

### Planning estimate for P1–P6

Nonbinding planning ranges discussed with the owner: **15–24 focused engineering weeks after P0**, including implementation, testing and integration. These are estimates, not approved delivery dates or a promise of unattended work. Provider approval, test-account access, missing policy decisions and integration findings can extend calendar time. Refine each phase after its prerequisites are verified; do not reduce acceptance criteria to meet a range.

| Phase | Planning range |
|---|---|
| P1 | 3–5 weeks |
| P2 | 4–6 weeks |
| P3 | 3–5 weeks |
| P4 | 1–2 weeks |
| P5 | 2–3 weeks |
| P6 | 2–3 weeks |

### P0 — prerequisites and compatibility contract

- [x] Read full specification and D01–D23; inspect current source, actual local schema and deployment definitions; document reuse/gaps/risks.
- [x] Recheck historical auth/role/notification findings against current code and tests.
- [x] Verify lockfile, current unit suite, TypeScript and applied local migration checksums.
- [x] Obtain approval for missing customer credit-ledger/manual-settlement domain (A01).
- [x] Product owner approved starting P0 against the latest working files on 11 December 2026.
- [ ] Obtain G01–G03 production/staging evidence without modifying production.
- [x] Add scoped transaction-role/context guards, sender ownership/default/provider safeguards and full phone/masked-contact matching regressions; test on a disposable real-schema PostgreSQL database.
- [ ] Complete wider system-path/credential transition and all service-required least-privilege reads/writes before global RLS enforcement or service activation. Local safeguards are not full T01 signoff.
- [x] Remediate B01 auth-policy and B02 tested user-management actor/transaction/seat paths locally; retain current evidence and remaining broader system/service/production gates; A03/B05/B06 now resolve the tested alert, trial and function reproductions. This does not close the transition item above.
- [x] Recheck auth/platform/worker/realtime boundaries with current source and PG16; historical six findings led to A02/B01/B02/A03/B05/B06 remediation. P0-16 adds a refreshed caller/object matrix and B08/B09 reproductions.
- [x] Remediate tested B08 password mutations locally, with same-client atomicity, credential/role/context checks and real handler/concurrency/fault regression evidence.
- [ ] Remediate B09 platform transactions and certify remaining caller/effect/credential paths; platform-wide audit and full ingress remain open.
- [x] Define P1 execution-contract boundaries, purpose/policy ownership, idempotency/acceptance/event keys, service identity and dispatch cutover in the P0 implementation document; executable service contracts remain P1 work.
- [ ] Review secret-reference/rotation, object-storage and scanner contracts; size DB/Redis/service budgets; align toolchain metadata and reproduce clean CI/Docker build.
- [ ] Rehearse backup/restore on isolated targets and prove website-independent deployment/rollback design.

**Exit:** approved architecture/migrations contract; passing auth/RBAC/isolation regressions on PostgreSQL 16; reproducible build; measured host baseline and restorable staging backup. Current audit alone does not satisfy this exit.

### P1 — service, durable lifecycle and central SES/authentication

- [ ] Independently built TypeScript service/image, private authenticated API, minimal env/secrets, non-owner DB role, scoped bounded pools, health/readiness/graceful drain and trace IDs.
- [ ] Additive outbox/message/attempt/event/side-effect-inbox contracts, request idempotency and monotonic event projections; durable recovery after Redis loss. Sensitive authentication payloads use a separate encrypted short-lived path, not ordinary message snapshots.
- [ ] Register separate auth, interactive, transactional, campaign, event and provisioning workloads; reserve actual provider rate for auth, implement bounded fairness/backpressure and verify no-eviction environment.
- [ ] Manual AWS bootstrap per specification: MFA/IAM, verified auth/notify domains, production access, regional quota, configuration sets, SNS/SQS, both DLQs, policy/redrive tests and alerts. Validate native tenant APIs in the selected account/region.
- [ ] SES adapter and bounded failure taxonomy; correlation tags/account scope, acceptance persistence, `UNKNOWN_ACCEPTANCE` holds/reconciliation; no unsafe retry/fallback.
- [ ] SQS/event receiver durably commits authenticated/correlated normalized events before ack; duplicate/repeat/out-of-order tests; transactional downstream outbox.
- [ ] Integrate existing CRM password-reset/security mail; implement only required missing auth/system callers/templates without changing token purpose/expiry/session semantics. Test invitation/OTP requirements against actual existing flows; MFA here already uses TOTP, not email OTP.
- [ ] Prove no tracking, no raw OTP/reset secrets in logs/history/archive; platform costs metered separately and tenant business disable does not block permitted authentication.
- [ ] Document controlled legacy email cutover and rollback; keep all business features dark until P2 policy/domain/credit gates.

**Exit:** T03/T06/T07/T08/T25 foundations pass with controlled AWS simulator/test accounts, service auth and isolation tests pass, healthy targeted canary and approved auth cutover. No arbitrary external send before SES production access and policy gates.

### P2 — safe tenant email, policy, ledger and history

- [ ] Native SES tenant/domain/configuration-set/resource provisioning, durable reconciliation, account-region-domain ownership registry and DNS wizard; preserve external DNS policies.
- [ ] Shared/user senders, real Reply-to, action/user/team/record/field permissions, authorized defaults/routing; verified provider state required.
- [ ] Register new Communications feature/action gates in existing registries: default off, inline trial expiry, platform emergency stop, API/worker/export/file/realtime enforcement and audit.
- [ ] Extend recipient/consent/preference/suppression data and old-link compatibility, signed preference tokens, RFC8058, dispatch-time revocation and safe normalization migration.
- [ ] Implement approved ledger in existing usage/admin surfaces: decimal/minor units, versioned prices, included/prepaid/postpaid accounting, atomic reserve/capture/release, unknown holds, BYO non-debit semantics, manual adjustment/settlement audit and reconciliation. No gateway implied.
- [ ] Guarded 202 send intent for individual, basic bulk and existing workflow/API callers; token rendering uses only permitted fields and authorized versions; all entry points share policy.
- [ ] Exact rendered sanitized content snapshot with headers/footer/attachments manifest; implement private object storage/scanning prerequisites before attachments/archive are enabled.
- [ ] One activity per message, independent delivery/engagement status, latest-event timestamp/index/keyset order, nested history, safe historical-content modal, record-authorized realtime updates and notification rules.
- [ ] Extend basic reports with acceptance/delivery/errors/credits/reconciliation and explicit freshness/availability; add tenant admin setup and platform health screens using existing UI primitives.

**Exit:** two-tenant API/service/worker/file/realtime isolation; real domain/DNS/event roundtrip; concurrency-safe ledger and consent tests; yesterday's clicked message reorders correctly; actual sent snapshot survives template edits. No trial/cap/safety bypass.

### P3 — complete email product

- [ ] Rich text, sanitized HTML and schema-based drag/drop using existing primitives where possible; reusable tenant/system catalogue, immutable versions, defaults/required variables, approved safe previews/test sends and attachments/assets.
- [ ] Extend campaigns with explicit validation/rejection/partial/failure states, immutable approval hash, per-occurrence run key, audience snapshot/dynamic policy, schedules/timezones/DST/catch-up, budgets and pause/cancel behavior.
- [ ] Stable randomized A/B allocations, explicit measurement windows, approved resend/frequency rules and event-triggered workflow integration; no second journey builder.
- [ ] External recipients/CSV/API registry, scoped matching/ambiguous-resolution and history linking; auto lead creation and external sending default off; use existing filters/import/report controls.
- [ ] Account/tenant/domain safety/reputation controls, rolling SES quota and rate management, suppressions and audited operational replay/pause.
- [ ] BYO SES cross-account role/verification/event/ownership support, secret rotation and billing/cost separation after central SES is proven.
- [ ] Full cohort-based engagement/reputation/financial/conversion datasets/rollups; dimensions and attribution versions, current-vs-historical owners, safe exports and reconciliation.

**Exit:** campaign load/approval/recurrence/address-dedupe tests and actual BYO test account pass; metrics reconcile independently; unsupported data is N/A; external-recipient policy and HTML/preview/file security tests pass.

### P4 — customer-owned WhatsApp outbound

- [ ] Extend existing provider/sender/template catalogue with versioned capability contracts; account ownership and no conflicting phone/provider configurations.
- [ ] Meta direct onboarding, actual approved template/language/components, create/sync/status lifecycle and verified outbound/status tests on pinned API version.
- [ ] Engati template sending and flow triggering as separate actions; use actual account-generated contracts; store `FLOW_TRIGGER_ACCEPTED` separately and never infer delivered/read.
- [ ] Platform-approved declarative generic connector definitions, immutable versions, vetted HTTPS hosts/auth/response/retry/webhook mappings; no scripts/eval or unofficial QR automation.
- [ ] Multi-connector/user/team sender permissions/defaults/routing, capabilities/test UI, customer-owned usage and rate-card confidence with no managed provider credit debit.

**Exit:** T16/T19/T20 and relevant isolation/rotation/throttle tests pass with actual designated provider accounts; absent capabilities remain unavailable. Existing SMS/telephony unchanged.

### P5 — WhatsApp inbound, inbox and unified campaigns

- [ ] Raw-body webhook verification/challenge, sender/WABA/account mapping, durable inbox, transport dedupe and wrong-account/replay rejection; normalize inbound messages/buttons/status without invented signals.
- [ ] Tenant/connector outbound vs inbound-tracking vs two-way modes, unmatched-recipient policy, optional lead creation disabled, permissions and retention.
- [ ] Inbound-established service window and sender continuity enforced on every reply; scanned private media and secure provider downloads.
- [ ] Inbox assignments/team/state/history, internal notes, per-user unread and optimistic locking; verified provider-backed bot/agent handover and duplicate-reply prevention.
- [ ] Extend current campaign executor/routing with channel allocation/preference/conditions, known-cost estimates and explicit safe fallback; keep complex journeys in workflows.
- [ ] Unified but correctly labeled reports and notification rules; distinguish acceptance, delivery, read and response availability by provider/mode.

**Exit:** T17/T18/T21/T22 plus cross-channel consent/credit/permission and concurrent agent tests pass. No fallback from unknown acceptance or platform suspension; unsupported handover/inbox cannot be enabled.

### P6 — full release evidence, recovery and gradual rollout

- [ ] Complete all T01–T30 evidence with code/migration/test IDs, actual staging artifacts, owner, result/date and residual risks; passing unit mocks alone never close provider tests.
- [ ] Run actual forecast/burst loads, fairness/auth reservation, DB/Redis budgets and agreed CRM regression targets; measure provider-occurrence lag separately from ingestion-to-UI lag.
- [ ] Rehearse DB/object/key restore, worker crash, DB outage, Redis loss, SQS/DLQ replay, unknown acceptance, account pause, token compromise, storage full, migration compatibility and previous-image rollback.
- [ ] Keyboard/focus/screen reader/mobile checks for tables/editors/wizards/modals/inbox; no unintended horizontal overflow, masked-field leakage, tracking in preview or inaccessible actions.
- [ ] Pin independent image versions, additive migrations and dark flags; get explicit release approval; enable internal/tenant canaries gradually; monitor incident thresholds and keep website untouched.

**Exit:** no unresolved release blockers; approved operating runbooks and restore evidence; accepted production capacity/security/commercial defaults. Production remains a shared single-VPS failure domain, not high availability.

## 7. Migration and compatibility rules

1. Allocate new forward-only SQL migrations after the current highest file. Recheck working-tree migrations immediately before implementation. Preserve existing text IDs and naming conventions; proposed snake_case logical names are not a reason to rename CRM tables.
2. Add compatible nullable projection/reference columns first; backfill with bounded resumable jobs; validate ownership/duplicates before new unique/composite FK constraints. Use concurrent indexes outside migration transactions only where supported by the actual runner. Validate query plans and lock budgets.
3. Existing `CommunicationOutbox` is the message authority; attempts/events/snapshots are children. If intent/domain-event outboxes are separate tables, give them distinct responsibilities and atomic handoff—no competing canonical message models.
4. Preserve legacy outbox/activity/template/consent IDs and history. Mark legacy content as legacy/partial where no exact snapshot exists; never fabricate exact historical HTML. Existing accepted messages do not gain new charges. Unknown historic sends require explicit reconciliation.
5. Preserve original timestamps. Actual consent/suppression tables retain some `timestamp without time zone` columns despite earlier conversion migrations; establish original timezone before conversion/backfill. Do not assume UTC or rewrite chronology silently.
6. Add `(tenantId,id)` ownership keys/FKs on communication relationships as appropriate. Platform tables and hybrid auth rows need explicit classifications and guarded paths; do not blanket-force RLS or make every existing nullable tenant column non-null.
7. Version normalization, policy, template, routing, price, report and provider contracts. Map old settings deliberately and validate user/field/record permissions before migration and dispatch. Retain opt-outs even when current email identity casing changes.
8. Exactly one dispatch owner per message/channel/version. Old worker and new service must not race. Rollback pauses/holds pending sends, preserves accepted/uncertain state, financial liabilities and SQS receipts, then restores a compatible image/flags; no destructive ledger down-migration.
9. Existing SMS/voice/case functions and independent website email/deployment remain working. Audit scoped CRM email integrations for eventual SES-only delivery without removing unrelated provider channels.
10. Check restore of database, private objects, config and encryption keys together. Archive deletion verifies upload/checksum and legal/reference holds before removal. Financial adjustments are append-only, not history edits.

## 8. Operator evidence collection before implementation/rollout

These are **read-only evidence commands**, not deployment instructions. Run on the known VPS repository, one line at a time. Review/redact outputs before sharing; do not paste `.env`, connection strings, tokens, full `docker inspect` environment output or a full interpolated Compose configuration.

```bash
cd /opt/unnatify-crm
git rev-parse HEAD
git branch --show-current
git status --short
docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env ps
docker stats --no-stream --format 'table {{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}\t{{.BlockIO}}\t{{.PIDs}}'
nproc
free -h
df -h / /opt/unnatify-crm
df -i / /opt/unnatify-crm
docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env exec -T web node scripts/check-migrations-applied.js
```

The migration checker is read-only but may fail if the running image lacks current files/settings; record the failure rather than running a migration. Query **the web runtime connection**, not merely the postgres admin account, for effective privilege evidence:

```bash
docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env exec -T web node -e 'const {Client}=require("pg");const c=new Client({connectionString:process.env.DATABASE_URL});(async()=>{try{await c.connect();const r=await c.query("select current_database() as db,current_user as role,rolsuper,rolbypassrls from pg_roles where rolname=current_user");console.log(JSON.stringify({runtime:r.rows,rlsEnabled:process.env.ENFORCE_TENANT_RLS==="true",restrictedUrlConfigured:!!process.env.TENANT_DATABASE_URL}));}catch(e){console.error(e.code||"CHECK_FAILED");process.exitCode=1;}finally{await c.end();}})();'
```

If a separate restricted URL is configured, verify its effective role/grants as well under the operator's protected access. Inspect Redis memory/eviction policy using authenticated `redis-cli` inside the service without revealing its password; actual queue/caching consumers and peak metrics require observation over a representative interval. Snapshot commands alone are not capacity proof. Restore rehearsals create an isolated target and belong to the subsequent approved engineering phase, not this read-only audit.

## 9. Provider documentation checks and remaining external limits

Official documentation was checked on 10 December 2026. SES now documents native tenants and resource associations; do not replace them with tags alone. Public documentation is not proof of permissions/availability in the chosen production account/region. See [SES tenant management](https://docs.aws.amazon.com/ses/latest/dg/tenants.html) and [CreateTenant](https://docs.aws.amazon.com/ses/latest/APIReference-V2/API_CreateTenant.html).

Current SES v2 `SendEmail` documents tenant context and structured content including attachment/header fields. Pin a compatible SDK and test exact snapshot/MIME behavior rather than assuming attachments always require a second delivery library. Acceptance remains distinct from delivery. See [SES v2 SendEmail](https://docs.aws.amazon.com/ses/latest/APIReference-V2/API_SendEmail.html).

Engati documents template sending and conversation-history APIs, but account entitlement, event correlation and safe handover must be proven with actual customer assets. Do not copy the documentation's sample credentials or treat flow acceptance as message delivery. See [Engati APIs](https://help.engati.ai/engati-apis).

Meta's platform has evolving message/template capabilities. Pin and test a supported version and account eligibility; do not assume every generic/Engati connection has Meta feature parity, or expose a universal click/read metric without verified provider support. See [Meta WhatsApp platform documentation](https://developers.facebook.com/documentation/business-messaging/whatsapp/overview/).

Pricing, regional production access, delivered mail headers, real webhook signatures, end-to-end delivery, actual VPS capacity and off-host restore are **not verified by this audit**. Proposed prices, retention periods and performance targets in the specification remain proposals until explicitly configured/approved. No AWS resources, provider subscriptions or production changes were made.

## 10. Approval and next action

Approve the Phase 0 architecture and phased plan before implementation. A01 billing extension is already approved. The recommended first implementation slice is **P0 isolation/ownership/recipient regression coverage and shared-contract design**, followed by the P1 service foundation; it is not a broad UI rewrite or an immediate production SES cutover.

**Update:** P0 local work has since been approved and the first safeguards/contract are implemented; see the linked progress record. Remaining system-role, capacity and restore gates are still open. This paragraph does not request approval again for already authorized P0 work.

For each implementation slice, update the companion matrix with actual file/migration/test references and results. Leave unmet external prerequisites visible. Approval of engineering changes does not authorize deployment, live sends, provider resource creation or independent website changes.
