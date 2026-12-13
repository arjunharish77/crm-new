# B04: approved durable platform-alert bridge

**12 December continuation:** B08 password mutation remediation passes locally; B09 is next. [Current handoff](AGENT_HANDOFF.md) and [B08 contract](B08_PASSWORD_WRITE_CONTRACT.md) own that work. A03 bridge/producer/permissions and its production release boundary are unchanged.

**P0-16 permission continuation:** [current principal/object matrix](SYSTEM_CALLER_PERMISSION_MATRIX.md) explicitly denies the future service general DomainEventOutbox publication/acknowledgement and direct platform notification writes. No A03 contract or implementation changed. B08/B09 are newly reproduced broader transition blockers; future internal operations still need concrete design approval before implementation.

**11 December 2026 — A03 approved for local implementation by the owner’s subsequent “proceed”. Implemented/tested locally for the scoped producer/bridge paths below; broader release acceptance remains open.** This does not change D01–D23, authorize production work or start the P1 communications service. [Handoff](AGENT_HANDOFF.md) · [writer contract](NOTIFICATION_AUDIT_WRITE_CONTRACT.md) · [runtime review](RUNTIME_PERMISSION_REVIEW.md).

## Problem and why this needs review

Usage reservations and trial mutations occur in a tenant transaction. Their tenant warnings and dedupe markers must commit or roll back with that change. Platform-admin recipients have null-tenant notification rows, which a restricted tenant transaction correctly cannot insert. Delivering those rows through a different connection before commit can announce a change that later rolls back; simply moving them after commit loses alerts if the process crashes between commit and delivery.

The repository already has `DomainEventOutbox`, including tenant RLS, version, idempotency key, status, retry fields and timestamps. Before A03, a search of `src` and the CRM worker found **no active application producer/consumer for that table**; A03 now adds the fixed-purpose producer/consumer described below. At the original audit bootstrap `fetch_pending_domain_events` / `ack_domain_event` were callable privileged functions, and the latter reproduced B06. Migration 0167 now makes them invokers with non-owner execution revoked; the A03 bridge still never uses them. A table and legacy SQL functions are not a working notification-delivery pipeline.

The approved implementation adds a **new internal event contract and a narrow CRM worker bridge** using that existing table. Its final delivery transaction touches one claimed tenant-owned outbox row and verified null-tenant platform notifications. The owner approved this explicit cross-scope bridge after the design was presented. It does not approve a general system-write helper or a future service credential.

## Approved scope

- Reuse PostgreSQL, the existing CRM worker/job registry/BullMQ queues, `DomainEventOutbox`, `Notification`, existing preference/recipient rules and shared realtime reader. No new framework, general event bus, user identity, billing domain, provider integration or parallel notification table.
- Add internal event type **`crm.platform_admin_notification.requested`**, **version 1**. Only CRM-owned usage/trial code emits it; no public endpoint or provider webhook may create this intent from supplied title/body/tenant data.
- Add recurring job **`notifications.processPlatformAlerts`** to the existing operational queue, initially bounded to 25 event IDs per tick and a 5-second interval. This cadence is a proposal for local/load validation, not a production latency guarantee; reserve authentication/interactive capacity and adjust to measured host budgets.
- The worker processes only that exact type/version. Other domain events remain untouched. It never calls the legacy SECURITY DEFINER fetch/ack functions or extends their grants.
- Extend the existing platform destination with an internal deterministic delivery ID and conflict handling for this path; ordinary existing alerts retain their present API/IDs. No browser event-shape or website change.
- New forward migration **0166** adds purpose/version-specific due and fairness partial indexes, with five-second lock and thirty-second statement timeouts. The exact discovery query uses the due index with 20,000 unrelated fixture events. Table/RLS/uniqueness/grants remain unchanged; only disposable databases were migrated. Production size/lock review remains a release gate.

## Version 1 envelope and authority

The row's `tenantId`, type, version and ID are authoritative; never accept a payload override. Illustrative envelope:

```json
{
  "kind": "USAGE_LIMIT",
  "source": {
    "metric": "MONTHLY_MESSAGES",
    "period": "2026-12",
    "level": 80,
    "occurrenceId": "eaa65b6c-75f9-4751-a4e3-e60719c2f7b9"
  },
  "title": "80% of messages this month limit used",
  "message": "CRM-authored warning text",
  "data": {"event": "USAGE_LIMIT_WARNING", "metric": "MONTHLY_MESSAGES", "level": 80, "limit": 100}
}
```

Allow `USAGE_LIMIT` or `MODULE_TRIAL` sources only, a validated category if one is already used, bounded strings and JSON size (32 KiB), known metric/threshold/module source fields and opaque IDs. No credentials, OTP/reset content, arbitrary recipient list, provider request, HTML/executable content or raw personal data. The consumer forces notification scope to platform and derives the originating tenant from the row. The strict schema accepts no tenant/recipient/URL override; the current payload contains no link or tenant-name lookup. Existing CRM-authored title/message are plain text. Recipient membership/activity and mute preferences are rechecked at delivery.

This is **internal execution authority**, not authentication. Existing route/RBAC and job-source authorization remain necessary. The future communications role must not receive authority to publish this internal event merely because its tenant matches: give it no general INSERT on this outbox or explicitly restrict types during the separately reviewed role provisioning. A03 does not approve a service credential or override B06.

## Producer transaction

1. Existing caller supplies its verified tenant context/transaction. Limit/timezone/counter, threshold marker and tenant-notification operations all use that client, sequentially where appropriate.
2. If a warning/expiry transition is newly won under the existing uniqueness/lock rules, insert the tenant notice and platform-alert intent on the same transaction. No platform-recipient discovery or owner-pool insert occurs while holding that tenant transaction.
3. Keep the existing alert uniqueness `(tenant, metric, period, level)` and trial locks/markers as producer dedupe. Generate an opaque occurrence ID only for the transition that won. Use `DomainEventOutbox`'s existing `(tenantId, idempotencyKey)` uniqueness for the new intent.
4. Seat/storage rearming must allow a genuinely new occurrence after usage falls and rises. Do not permanently dedupe all future alerts by metric/period/level. A locked trial warning/expiry occurrence also has its own identity; replaying the same occurrence does not create another intent.
5. A SQL error must roll back the intended atomic tenant operation, or run only inside a deliberately isolated existing savepoint with documented semantics. Do not swallow an aborted SQL transaction and report a successful reservation/trial update.
6. Independent post-seat checks observe committed counts, as B02 already requires. Their own alert marker/tenant notice/intent become an atomic unit; they do not claim the earlier user update and subsequent warning are one transaction.

## Consumer, leases and narrow cross-scope delivery

1. A fixed CRM-only metadata discovery query returns at most 25 due opaque event IDs/tenant IDs for this type/version, ordered deterministically. No payload/content is returned through a broad discovery helper. Validate query plans and fairness so one tenant cannot indefinitely block others.
2. Re-read and claim the exact saved event in a short tenant-scoped transaction, with row locking/skip-locked semantics and fixed type/version/status predicates. Only a saved event from that discovery may establish job scope; an arbitrary job/body tenant is insufficient. Load/validate its bounded payload in this scope.
3. Use existing `retryCount` as a monotonic claim generation and `updatedAt` for stale-lease eligibility. Do not depend on round-tripping microsecond timestamps through JavaScript as an exact lease token. Reclaiming a stale event increments the generation, fencing an earlier worker.
4. The private delivery bridge opens a short **CRM owner connection transaction**. It locks only the claimed row with explicit ID, tenant, type, version, `PROCESSING` status and claim-generation predicates. It refuses stale/mismatched claims before touching notifications. It is not a public/general system-transaction API and never writes leads, users, entitlements, billing or arbitrary tenant tables.
5. Resolve eligible active null-tenant platform admins and call the existing checked platform destination with that same owner client. Use a deterministic UUID-compatible notification ID per `(eventId, recipientId)` and `ON CONFLICT DO NOTHING`. No nested owner-pool checkout while a connection is held. Page recipient discovery or impose a documented operational bound rather than loading an unlimited list.
6. Mark only that claimed event `PROCESSED` in the same delivery transaction, then commit. Notification insertion and acknowledgement are atomic: crash before commit leaves neither; crash after commit leaves both. No uncommitted tenant business mutation is bridged into platform scope.
7. If there are no eligible recipients, record successful processing with an opaque `NO_ELIGIBLE_PLATFORM_RECIPIENTS` outcome and no notification. Do not silently route to an arbitrary user or retry forever. This preserves eligibility-at-delivery semantics rather than replaying old alerts to future administrators.
8. Controlled retry uses the existing retry fields with bounded backoff/jitter. Implemented local defaults: five attempts, 5-minute stale-lease threshold, then `FAILED` with a stable redacted code. Never store raw database/provider errors or notification text in worker logs. Expose counts/opaque IDs through existing operational logging/health mechanisms. No unauthenticated replay endpoint is added.
9. Processed events cannot be resent by the normal retry path, even if a user later deletes a notification. Any future manual replay must require existing platform permission/audit and distinguish retrying an unprocessed event from deliberately creating a new occurrence.

The private owner bridge is deliberately narrow, but uses the existing owner credential; **it does not certify that credential for the future communications service**. Least-privilege deployment remains a separate P0 gate. A future restricted bridge principal/function must preserve the same fixed predicates and be reviewed under B06, rather than simply granting arbitrary cross-tenant DML.

## Usage and trial integration order

1. Complete `reserveMonthlyMessage` client propagation through period/timezone, threshold/dedupe and tenant notices. A rolled-back send intent must not retain a monthly counter, marker, tenant notice or platform intent.
2. Apply the same atomic alert unit to committed seat/storage threshold evaluation and preserve rearming/deduplication.
3. Integrate trial tenant notices/intents with their existing entitlement/lifecycle/audit transaction and locks. Do not use a null-context transaction or query global recipients from the restricted client.
4. Address B05 bounded due-trial discovery and per-tenant execution separately, including warning/expiry competition, extension/conversion races and dependent-module suspension. Do not mark B05 passed just because the alert bridge works.
5. Keep actor/source, preferences, security category, record authorization and A02 ID-only reader contracts. No direct SMS/email/WhatsApp/telephony dispatch is part of this bridge.

## Acceptance evidence and remaining boundaries

- [x] Counter/threshold marker/tenant notice/platform intent roll back together; commit persists intended effects. Standalone queue INSERT failure is injected and rolls back all four.
- [x] Two-held-runtime-connection finite reservations complete without a third checkout; earlier uncommitted timezone/month checks remain passing.
- [x] Competing workers and stale-lease recovery pass on real PG16; stale claim/generation/hash and foreign identity refusal have focused unit coverage. SQL acknowledgement error and zero-row acknowledgement both roll back notification inserts in real PG16.
- [x] Retry after acknowledgement failure creates one notice and matching processed marker. Processed events are not replayed after notice deletion. Tests inject database failure/rollback at commit-boundary effects; no OS process-kill/power-loss drill is claimed.
- [x] Malformed/oversize/occurrence-mismatch envelopes fail with redacted errors. Wrong/future version and unrelated events remain untouched. Exact tenant/type/version/generation/hash predicates are unit-checked and used in real claims.
- [x] Revoked/inactive/deleted/tenant-owned platform users excluded; mute and mandatory SECURITY rules preserved.
- [x] Seat dedupe/rearm, scoped concurrent trial warning/expiry and locked warning extension outside its window covered. Storage preserves its prior projection semantics and passes the legacy smoke; exhaustive upload/byte reservation and re-warning races remain outside this proof.
- [x] Existing B01/B02/B04/A02, CLI/unit/type/lint/PG16 checks pass; registry and worker processor remain aligned. Exact query-plan/index check performed locally.
- [x] B05 bounded headless discovery and tested locked extension/conversion/deletion/replacement, re-warning and dependent lifecycle rollback now pass locally; see the dated continuation below. Full inline dispatch/entitlement and release acceptance remain separate.
- [x] B06 legacy function isolation, controlled regrant RLS and qualified runtime guard pass locally; see [function plan](B06_FUNCTION_PERMISSION_PLAN.md).
- [ ] Explicitly deny the actual future-service principal publication of this internal producer purpose; existing fixture grants and restricted-client platform INSERT denial are not a service grant list.
- [ ] Actual Redis worker cadence, production-size query/transaction/pool/load budgets, deployed external-consumer inventory, packaging and full release/recovery evidence.

## Implemented paths and verification, 11 December 2026

**Historical A03/P0-13 evidence; current B05 continuation follows below.**

- Contract: [platform-alert-contract.ts](../../src/lib/server/platform-alert-contract.ts), strict discriminated envelope with source/data consistency, 32 KiB limit, bounded plain text and stable redacted errors.
- Producer/consumer: [platform-alert-outbox.ts](../../src/lib/server/platform-alert-outbox.ts). Claim uses five attempts, five-minute stale lease, generation plus payload hash; retry delay grows with bounded jitter. Recipient pages are 100, event batch at most 25. Same-client checked platform INSERTs and exact one-row acknowledgement commit together. A deterministic ID conflict belonging to another user/tenant fails without overwriting it.
- Callers: usage limits, standalone/supplied-client communication queue and scoped module-trial effects; no pre-commit global recipient lookup. Earlier post-seat writes and projected storage upload behavior retain their separate transaction boundaries.
- Worker: existing operational queue `notifications.processPlatformAlerts`, five-second repeat. Source/registry unit tests pass; real Redis/load cadence remains unrun.
- Indexes: [0166](../../migrations/0166_platform_alert_outbox_indexes.sql), applied only to generated fixtures. Query plan with 20,000 unrelated rows used the partial due index; activated-run execution 8.103 ms before / 0.172 ms after. No production performance promise.
- Verification: **339 unit files / 4,041 tests**, TypeScript/full CRM lint and focused PG16.14 command pass. [Default native checks](../../scripts/lib/platform-alert-check.ts) plus existing usage/lifecycle/health/session smokes pass. Activated wider audit now reports **B05/B06**, exit 2; B04 reproduction passes. See [P0-13](PROGRESS.md#p0-13--11-december-2026-a03-transactional-alerts-and-durable-platform-delivery).

## B05 continuation, 11 December 2026

The planned discovery integration now passes locally: a fixed CRM metadata-only SELECT returns at most 200 saved entitlement/tenant/module IDs; explicit tenant execution rechecks the exact ID/non-core membership/current state under lock. A03 event schema, private bridge and atomic delivery/ack are unchanged. Headless two-tenant/concurrent checks and actual locked extension/conversion/deletion/replacement, warning rearm, dependency lifecycle/audit/intent-failure rollback and parent/foreign scope checks run in every disposable harness invocation.

Historical B05 evidence: **339 files / 4,047 tests**, type/full lint and focused PG16.14 pass; activated wider audit reports only **B06**, exit 2. No new B05 migration/env/dependency, website or production change. A03 0166 remains fixture-applied only. D23 inline expiry/dispatch, future service grants, actual Redis/load/build/recovery and full P0 exit remain open. See [B05 contract/evidence](RUNTIME_PERMISSION_REVIEW.md#b05-local-remediation-bounded-trial-discovery-and-locked-execution) and [P0-14](PROGRESS.md#p0-14--11-december-2026-b05-headless-trial-discovery-and-locked-races).

## B06 continuation, 11 December 2026

Migration 0167 hardens eight unused legacy helpers and retains the active lead-category helper under caller RLS; all nine are invokers with fixed paths. The runtime guard now rejects executable public-schema definers and uses qualified catalogs against temporary shadowing. A03 event/producer/private bridge, lease/idempotency and browser/trigger contracts are unchanged.

**339 files / 4,048 tests**, type/full lint and focused PG16.14 pass. Activated wider audit has no findings; historical mode reports B07 only. Native tests cover all legacy helpers, deliberate regrant under RLS, owner/group-chain/default/temporary-object compatibility and the 21-check status smoke. Migration 0167 is fixture-applied only. Future service grants, actual external consumers, system-call inventory, full HTTP/load/build/recovery and P0 release exit remain open. [P0-15](PROGRESS.md#p0-15--11-december-2026-b06-function-permissions-and-runtime-guard).

## Release and rollback boundary

A03 authorizes **local implementation and disposable tests only**. It does not authorize a VPS change, provider send, production role/grant/flag change, ID-only producer cutover or website edit. Keep the worker handler independently identifiable and event version fixed. A prior compatible application can leave these new intents pending without dispatching them; ensure an older generic external consumer cannot consume the new type before any eventual release. Confirm actual deployed/external consumer inventory before production, since repository search alone cannot certify other processes.

B06 function isolation passes locally; release must verify the actual deployed catalog/ACLs and external consumers, then satisfy the existing notification reader-first/B07 cutover requirements before granting a restricted communications principal. Collect real image/CI/backup/restore and deployment evidence separately. The immutable processed-event/notification state is retained on rollback; do not delete accepted history or blindly replay events. Build/Docker/worker/live-provider readiness is not established by this document.

## Approval record

A03 was presented as a concrete new internal event/worker and narrow cross-scope delivery/acknowledgement contract. The owner replied **“proceed”**, approving local implementation. Do not ask again for this contract approval. Production activation, actual service grants and any genuinely new architectural change require their own review. No additional framework/table/dependency/environment setting was introduced.
