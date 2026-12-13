# P1 — Section 2: Durable intents, attempts, claim/lease/fence, queues and fairness

> Plan only (13 December 2026). Nothing here is built. Start only after the [P1 entry criteria](P1_PLAN.md#3-entry-criteria-p1-implementation-may-start-only-when-all-hold). Migration numbers are the next free ones at implementation time.

## Section summary

This section turns the [P0 execution contract](../communications-phase-0/P0_IMPLEMENTATION.md#2-p1-execution-contract-defined-by-p0) into working code:
- additive lifecycle columns on `CommunicationOutbox` (still the canonical business message) and a separate platform-scope `PlatformMessageIntent` for authentication/system mail;
- the CRM's fixed-purpose signed operations from [G2 §4.2](../communications-phase-0/G2_SERVICE_PRINCIPAL_DESIGN.md#42-crm-private-operations-the-service-calls-them-crm-does-the-work): claim, eligibility recheck, auth payload, report outcome;
- `UNKNOWN_ACCEPTANCE`: an attempt that may have been transmitted is never blindly resent;
- the service's dispatcher, the six workload queues on the comm Redis, append-only attempt records, Redis-loss recovery;
- reserved SES capacity for authentication and bounded per-tenant fairness.

Invariants that every task keeps (P0 §2 "Dispatch and idempotency invariants" 1–10): eligibility is rechecked at dispatch; the idempotency key plus request hash identifies one operation; a lease and an attempt row exist before any network call; acceptance is captured once; ambiguous transmission becomes `UNKNOWN_ACCEPTANCE`; retries only for proven transient pre-acceptance failures; legacy B10 behavior is unchanged for `LEGACY` rows.

Requirements: D01, D23 (platform auth independent of business entitlements); T01, T03, T08, T25, T26/T28 (partial).

**What existing users will notice:** nothing. Every existing producer still writes `dispatcher='LEGACY'` rows and the B10 worker sends them exactly as before.

**Migrations used:** M-C (outbox lifecycle) and M-D (platform intent, platform suppression, platform settings, event projection, and the `comm.attempt` FKs), see [P1_PLAN §6](P1_PLAN.md#6-migrations-needed-described-numbers-are-the-next-free-ones-at-implementation-time). M-D needs M-A (p1-1) first.

**Order:** 2.1 → 2.2 → 2.3 → 2.4 → 2.5 → 2.6; 2.7 after 2.4/2.5 and p1-1; 2.8 with 2.7.

**Task list**
- P1-2.1 Migration M-C: outbox lifecycle columns; B10 discovery limited to `LEGACY`
- P1-2.2 Migration M-D: platform intent, platform suppression, platform settings, event projection, attempt FKs
- P1-2.3 CRM platform intent producer (idempotent, sealed payload, expiry, route chosen once)
- P1-2.4 CRM `claim` operation (fair bounded selection, lease/generation, open attempt → `UNKNOWN_ACCEPTANCE`, eligibility)
- P1-2.5 CRM `payload` and `outcome` operations (fence, exactly-once transitions, payload consumption)
- P1-2.6 CRM jobs: expiry, attempt reconciliation, unknown-acceptance ageing
- P1-2.7 Service: dispatcher, workload queues, attempt/result writes, outcome reporter, Redis-loss recovery
- P1-2.8 Service: rate budget with reserved auth capacity and rolling 24-hour quota; fairness tests

---

### Task P1-2.1: Migration M-C: outbox lifecycle columns; B10 discovery limited to `LEGACY` (P0 invariants 2, 3, 10; E3, E4)

**Why:** `CommunicationOutbox` has six legacy states, no idempotency key, no expiry, no claim generation and no acceptance-uncertainty state (TRACEABILITY §2 "Messages/intents"). The P1 dispatcher must not race the B10 worker for the same row.

**Files:**
- Create: `migrations/<next>_communication_outbox_lifecycle.sql`
- Modify: `src/lib/server/communications.ts`: in `processCommunicationOutbox`, both the discovery query and the per-message `for update skip locked` reread add `and o.dispatcher = 'LEGACY'`; `queueCommunicationOnClient` writes `dispatcher` explicitly (`LEGACY`) and accepts optional `idempotencyKey`/`category`/`expiresAt` (validated, never from a raw request body: the manual-message route keeps its allowlist from A4-10)
- Modify: `tests/communications.test.ts`, `tests/communications-outbox-lease.test.ts` (SQL text expectations include the new predicate)
- Test (create): `tests/communication-outbox-lifecycle.test.ts`; native `scripts/lib/comm-outbox-lifecycle-check.ts` in the harness

**Interfaces (M-C):**
- Columns: `dispatcher text not null default 'LEGACY' check (dispatcher in ('LEGACY','COMM_SERVICE'))`; `"claimId" text`; `"claimGeneration" integer not null default 0`; `"idempotencyKey" text`; `"requestHash" text`; `category text` (spec §9 categories, check constraint, nullable for legacy rows); `"expiresAt" timestamptz`; `"acceptedAt" timestamptz`; `"latestEventAt" timestamptz`; `"latestEventType" text`; `"deliveryState" text` (`NONE|DELIVERED|BOUNCED|COMPLAINED|REJECTED|DELAYED`).
- Status check recreated to add `UNKNOWN_ACCEPTANCE` and `EXPIRED` (keep `CANCELLED` from 0160).
- Partial unique index (`"tenantId"`, `"idempotencyKey"`) where `"idempotencyKey" is not null`.
- Partial index (`status`, `"nextAttemptAt"`) where `dispatcher = 'COMM_SERVICE'` for the claim query.
- Timeouts as in 0166. No backfill (legacy rows keep defaults).

- [ ] **Step 1: failing tests.** `tests/communication-outbox-lifecycle.test.ts`: the B10 discovery SQL contains `dispatcher = 'LEGACY'` in both statements; `queueCommunicationForTenant` with a duplicate `idempotencyKey` and identical content returns the existing row; with different content throws `IDEMPOTENCY_KEY_REUSED`; an `expiresAt` in the past is refused. Native check: a `COMM_SERVICE` row is never claimed by a real B10 tick in either RLS mode; the duplicate key across two concurrent transactions yields one row.
- [ ] **Step 2: run and see them fail.** `npx vitest run tests/communication-outbox-lifecycle.test.ts`.
- [ ] **Step 3: implementation.** Migration as specified; the two predicates; idempotency handling with `insert … on conflict ("tenantId","idempotencyKey") where … do nothing returning`, then a reread comparing `requestHash` (SHA-256 of the normalized authorized request).
- [ ] **Step 4: run and see them pass;** full `npm test`.
- [ ] **Step 5: Verify.** Focused PG16 harness → 0 (all B10/B16/B17 checks unchanged); `npx tsc --noEmit -p .`; `npm run lint:crm`. On a migrated disposable DB, `explain` of the claim query (2.4) uses the partial index with 20 000 unrelated `LEGACY` rows (same method as 0166).
- **Manual check:** none; nothing visible changes.

---

### Task P1-2.2: Migration M-D: platform intent, platform suppression, platform settings, event projection, attempt FKs (P0 §2 platform scope; E2, E5)

**Why:** Platform users can have a null tenant and `CommunicationOutbox."tenantId"` is NOT NULL. P0 §2 and G2 §6 require platform auth/system mail to be an explicitly separate scope, not a null-tenant business send. The sealed payload must live in a CRM-owned row that the service can only reach through the `payload` operation.

**Files:**
- Create: `migrations/<next>_platform_message_intent.sql`
- Test (create): `tests/platform-intent-migration.test.ts` (static SQL review); native assertions in `scripts/lib/comm-platform-intent-check.ts`

**Interfaces (M-D):**
- `public."PlatformMessageIntent"`: `id`, `purpose` (`AUTH_PASSWORD_RESET`, `AUTH_INVITE`, `SYSTEM_SECURITY_NOTICE`; extendable by later migrations), `category` (`AUTHENTICATION|SYSTEM`), `"subjectUserId"` (FK `User`), `"subjectTenantId"` (nullable; attribution only, never authorization), `recipient` (normalized email), `route` (`SMTP|SES`, fixed at creation), `status` (`QUEUED|SENDING|SENT|FAILED|SUPPRESSED|EXPIRED|UNKNOWN_ACCEPTANCE|CANCELLED`), `attempts`, `"claimId"`, `"claimGeneration"`, `"leaseExpiresAt"`, `"nextAttemptAt"`, `"expiresAt"` (not null), `"sealedPayload"` text (nullable; encrypted with `encryptSecretAtRest` from `src/lib/server/secret-encryption.ts`), `"payloadConsumedAt"`, `"templateId"`, `"templateVersion"`, `"providerMessageId"`, `"acceptedAt"`, `"latestEventAt"`, `"latestEventType"`, `"deliveryState"`, `"errorCode"`, `"idempotencyKey"` unique, `"createdAt"`, `"updatedAt"`. Check: `"sealedPayload" is null` whenever status is terminal. RLS enabled with **no** tenant policy (platform table; documented like `PlatformAdmin` in SCHEMA_PERMISSION_INVENTORY); no grant to `comm_service`.
- `public."PlatformEmailSuppression"`: `id`, `"addressHash"` (SHA-256 of normalized address), `address`, `reason` (`HARD_BOUNCE|COMPLAINT|MANUAL`), `"sourceInboxId"`, `"createdAt"`, `"revokedAt"`, `"revokedBy"`, `"revokeReason"`; unique active (`"addressHash"`, `reason`) where `"revokedAt" is null`.
- `public."PlatformCommunicationSettings"` singleton (`id='singleton'`): `"systemEmailRoute"` (`SMTP|SES_CANARY|SES`, default `SMTP`), `"canaryUserIds"` text[], `"updatedBy"`, `"updatedAt"`.
- `public."CommunicationEventProjection"`: `"inboxId"` PK (FK `comm.provider_event_inbox`), `status` (`PENDING|PROJECTED|QUARANTINED|IGNORED_SIMULATOR|FAILED`), `attempts`, `"leaseExpiresAt"`, `"matchedScope"`, `"matchedId"`, `"lastErrorCode"`, `"projectedAt"`.
- `comm.attempt` FKs: `"outboxId"` → `CommunicationOutbox(id)`, `"platformIntentId"` → `PlatformMessageIntent(id)` (owner-checked).

- [ ] **Step 1: failing test.** Static review: no `grant` to `comm_service` on any new `public` table; the terminal-status/sealed-payload check exists; `subjectTenantId` is nullable and appears in no policy. Native: `comm_service` is denied SELECT on all four tables; insert into `comm.attempt` with a real intent id succeeds, an unknown one → 23503.
- [ ] **Step 2: run and see it fail.**
- [ ] **Step 3: implementation.** As specified, timeouts as in 0166.
- [ ] **Step 4: run and see it pass;** focused harness → 0.
- [ ] **Step 5: Verify.** Reapply → `Skipped`; `npm run db:check-migrations` against the disposable DB only.
- **Manual check:** none.

---

### Task P1-2.3: CRM platform intent producer (P0 §2 "CRM → durable intent"; G2 §6; D23)

**Why:** Auth/system mail must be durable, idempotent, sealed and short-lived. The route (SMTP or SES) is chosen once when the intent is created so a message can never be sent by both paths (spec §9 "never dual-send").

**Files:**
- Create: `src/lib/server/platform-messages.ts`
- Test (create): `tests/platform-messages.test.ts`; native `scripts/lib/comm-platform-intent-check.ts`

**Interfaces:**
- `createPlatformMessageIntent(input, client)` where `input = { purpose, subjectUserId, subjectTenantId, recipient, rendered: { subject, html, text }, templateId, templateVersion, expiresAt, idempotencyKey }` and `client` is the caller's transaction client (the token and the intent commit together).
  - Normalizes the recipient; if an active `PlatformEmailSuppression` exists for its hash, writes the intent as `SUPPRESSED` with no payload and returns (no enumeration signal to the HTTP caller; the caller already returns a constant answer).
  - Reads `PlatformCommunicationSettings` on the same client to pick `route`: `SES` when `systemEmailRoute='SES'`, or when `SES_CANARY` and the subject user is an active platform admin or in `canaryUserIds`; otherwise `SMTP`.
  - `route=SES`: stores `sealedPayload = encryptSecretAtRest(JSON.stringify(rendered))`, status `QUEUED`, `nextAttemptAt=now`.
  - `route=SMTP`: stores nothing sealed and returns `{ route: "SMTP", rendered }` so the caller sends through the existing `sendSystemEmail` **after commit**, then calls `markPlatformIntentSmtpResult(id, ok)`. (Temporary until cutover; removed with SMTP at P1 exit.)
  - `expiresAt` must be in the future and no later than the underlying token's expiry; `AUTHENTICATION` intents are capped at the token expiry, `SYSTEM` at 24 hours.
  - Duplicate `idempotencyKey` returns the existing intent without creating a second one.
- No tenant business entitlement, module flag or trial state is read (D23: platform auth independent of business features), and nothing here can create a tenant business send.

- [ ] **Step 1: failing tests.** `tests/platform-messages.test.ts` (query layer mocked):
  - route SMTP by default; SES when the setting says SES; canary picks SES only for platform admins/allowlisted users;
  - sealed payload is ciphertext (no plaintext substring of subject/body/link appears in any SQL parameter except through `encryptSecretAtRest`);
  - suppressed recipient → `SUPPRESSED`, no payload, no SMTP rendered returned;
  - expiry after the token expiry is refused (`PLATFORM_INTENT_EXPIRY_INVALID`);
  - duplicate idempotency key → one row.
  Native: the token row and the intent roll back together on an injected failure; concurrent duplicate keys → one intent.
- [ ] **Step 2: run and see them fail.**
- [ ] **Step 3: implementation.** As specified, using the caller's client only (no nested pool checkout).
- [ ] **Step 4: run and see them pass.**
- [ ] **Step 5: Verify.** Focused harness → 0; `npx tsc --noEmit -p .`; `npm run lint:crm`.
- **Manual check:** none until p1-4 wires callers.

---

### Task P1-2.4: CRM `claim` operation (G2 §4.2 claim + eligibility; P0 invariants 1, 3, 4; T01, T08, T26)

**Why:** The service must get only due, eligible work, bounded and fair, with a lease and generation that later calls must present. If a previous generation inserted a `comm.attempt` row but no `comm.attempt_result`, the provider may have received the request: the message must become `UNKNOWN_ACCEPTANCE`, never be sent again.

**Files:**
- Create: `src/lib/server/comm-operations.ts` (claim, eligibility, payload, outcome; shared by the routes)
- Create: `src/app/api/internal/communications/claim/route.ts`, `src/app/api/internal/communications/eligibility/route.ts` (both via `commServiceRoute` from p1-1.6)
- Test (create): `tests/comm-claim.test.ts`; native `scripts/lib/comm-claim-check.ts`

**Interfaces:**
- Request `ClaimRequest { contractVersion, workload, batchSize (1–25) }`. Response `ClaimResponse { contractVersion, claims: Array<{ claimId, generation, leaseExpiresAt, scope: "PLATFORM"|"TENANT", intentRef, workload, channel: "EMAIL", recipient, sender: { from, replyTo? }, configurationSet, correlation: { intentRef, attemptHint }, expiresAt, hasSealedPayload, content?: { subject, html, text } }> }`. Platform intents never include `content` (the service fetches the sealed payload with `payload`); tenant rows (P2) include the exact rendered content. Opaque `intentRef` values, never raw tenant IDs in tags.
- Workload → source mapping in P1: `auth` → `PlatformMessageIntent` with `category='AUTHENTICATION'` and `route='SES'`; `transactional` → `PlatformMessageIntent` with `category='SYSTEM'` and `route='SES'`, then (P2) tenant `COMM_SERVICE` transactional rows; `interactive`, `campaign` → tenant `COMM_SERVICE` rows only (none in P1 production). `events`, `provisioning` are not claimable.
- Selection (tenant rows): bounded fair selection, e.g. rank due rows per tenant (`row_number() over (partition by "tenantId" order by "nextAttemptAt", id)`) and take round-robin by rank across tenants up to `batchSize`, joined to ACTIVE tenants. A tenant with 10 000 due rows and a tenant with 1 get served in the same claim. Platform intents are their own bucket in `auth`/`transactional`.
- Per selected row, in one short transaction (tenant rows: the existing exact-tenant scoped transaction pattern from B10, `communicationWorkerTransaction`; platform rows: a fixed-purpose CRM owner transaction on that one table, like the A03 bridge):
  1. `for update skip locked` with exact id/status/due predicates.
  2. **Open-attempt rule:** if a `comm.attempt` exists for this intent with no `comm.attempt_result`, set status `UNKNOWN_ACCEPTANCE` (reservation/hold stays, `sealedPayload` kept only until expiry), do not claim.
  3. **Eligibility recheck** in spec §4 order. Platform intents: platform communication pause (see below), not expired, recipient not platform-suppressed, subject user still exists. Tenant rows: tenant ACTIVE, module/feature entitlement (inline trial expiry), configuration, consent/suppression, approval, sender ownership, expiry (P2 adds credits). Failure → stable code; terminal for `EXPIRED`/`SUPPRESSED`/`FEATURE_DISABLED` (cancel), hold for transient (`CONNECTOR_UNHEALTHY`).
  4. Claim: new `claimId` (random), `claimGeneration + 1`, status `SENDING`, `leaseExpiresAt = now + 5 min` (per row clock, like B10), `attempts + 1`.
- **Platform pause:** a `PlatformCommunicationSettings` field is not added in P1; the kill switch is `COMM_DISPATCH_WORKLOADS` (service) plus the existing module emergency for tenant rows (`src/lib/server/module-emergency.ts`). A tenant suspension never blocks a platform intent (D23, spec §8 last line).
- `eligibility` route: `{ claimId, generation }` → re-runs step 3 under the row lock with the claim fence (`checkCommClaimFence`), so the service can recheck immediately before sending.

- [ ] **Step 1: failing tests.** `tests/comm-claim.test.ts` (unit, SQL mocked) and native `comm-claim-check.ts` (real PG16, both RLS modes):
  - two concurrent claims on the same due rows → each row claimed once;
  - generation increments on reclaim after lease expiry; a stale generation is refused by `eligibility` (`CLAIM_SUPERSEDED`), an expired lease (`CLAIM_EXPIRED`), a foreign/unknown claim (`CLAIM_NOT_FOUND`);
  - an intent with an attempt and no result → `UNKNOWN_ACCEPTANCE`, not in the response;
  - an expired platform intent → `EXPIRED`, payload cleared, not claimed;
  - tenant suspended after enqueue → its `COMM_SERVICE` rows not claimed; a platform intent for a user of that tenant **is** claimed;
  - fairness: tenant A 200 due, tenant B 1 due, `batchSize=10` → B's row included;
  - `LEGACY` rows are never returned;
  - response contains no `content` for platform intents and no raw tenant id in correlation fields.
- [ ] **Step 2: run and see them fail.**
- [ ] **Step 3: implementation.** As specified; reuse `activeCommunicationTenant`-style locking and `checkCommClaimFence`.
- [ ] **Step 4: run and see them pass;** focused harness → 0.
- [ ] **Step 5: Verify.** `npx tsc --noEmit -p .`; `npm run lint:crm`; claim query plan uses the M-C partial index.
- **Manual check:** none (no traffic in P1 until p1-4 producers and the release).

---

### Task P1-2.5: CRM `payload` and `outcome` operations (G2 §4.2; P0 invariants 4, 5; T03, T08)

**Why:** The service needs the sealed auth payload exactly while it holds a valid claim, and the CRM must move status under the claim fence exactly once. Acceptance is captured once; a timeout after possible transmission becomes `UNKNOWN_ACCEPTANCE`; retries only for proven transient pre-acceptance failures.

**Files:**
- Modify: `src/lib/server/comm-operations.ts`
- Create: `src/app/api/internal/communications/payload/route.ts`, `src/app/api/internal/communications/outcome/route.ts`
- Test (create): `tests/comm-payload-outcome.test.ts`; native `scripts/lib/comm-outcome-check.ts`

**Interfaces:**
- `PayloadRequest { claimId, generation }` → `{ subject, html, text }`. Allowed only with a valid fence, status `SENDING`, not expired, not consumed, and **no open attempt from an earlier generation**. Decrypts with `decryptSecretAtRest`. Response `no-store`; never logged.
- `OutcomeReport { claimId, generation, attemptId, outcome, providerMessageId?, errorCode?, retryAfterSeconds? }`. The CRM rereads `comm.attempt` + `comm.attempt_result` for `attemptId` and refuses unless both exist and match the claim and outcome (the service's own durable record is the evidence; the HTTP body alone is not trusted).
  - `ACCEPTED`: status `SENT`, `acceptedAt`, `providerMessageId`, `sealedPayload = null`, `payloadConsumedAt = now`, clear lease. Tenant rows (P2): capture the reservation here, once.
  - `REJECTED` (permanent: invalid recipient, message rejected, identity not verified): `FAILED`, payload cleared. Tenant rows (P2): release.
  - `TRANSIENT` (throttling, 5xx **before** transmission was possible, connection refused): back to `QUEUED`, `nextAttemptAt` with bounded exponential backoff and jitter, honoring `retryAfterSeconds`, never beyond `expiresAt` (then `EXPIRED`). Maximum attempts 5.
  - `UNKNOWN_ACCEPTANCE`: status `UNKNOWN_ACCEPTANCE`; reservation held (P2); platform payload kept sealed only until `expiresAt`, then cleared by 2.6; reconciled by events (p1-3.5) or manual resolution (p1-4.7).
  - A second report for the same attempt is idempotent (same result, no second transition). A report for a stale generation is refused and changes nothing.
- No effect (activity, notification, workflow) happens inside these operations for platform intents (spec §9: no lead activity for auth). Tenant-row effects (P2) start after commit via existing writers.

- [ ] **Step 1: failing tests.**
  - payload once per valid claim; refused for stale generation, expired intent, consumed payload, or when an earlier generation has an open attempt;
  - outcome refused when the `comm.attempt_result` row is missing or disagrees with the body;
  - concurrent duplicate `ACCEPTED` reports → one transition;
  - `TRANSIENT` near expiry → `EXPIRED`, never re-queued past `expiresAt`;
  - after `ACCEPTED`, the intent's `sealedPayload` is null (native check reads the row).
- [ ] **Step 2: run and see them fail.**
- [ ] **Step 3: implementation.** As specified.
- [ ] **Step 4: run and see them pass;** focused harness → 0.
- [ ] **Step 5: Verify.** `npx tsc --noEmit -p .`; `npm run lint:crm`; a log-capture test asserts no decrypted payload text appears in any log line during these operations.
- **Manual check:** none.

---

### Task P1-2.6: CRM jobs: expiry, attempt reconciliation, unknown-acceptance ageing (P0 invariants 4–6; T08, T25)

**Why:** Sealed payloads must not outlive their token; outcomes the service recorded but failed to report must still reach the CRM; `UNKNOWN_ACCEPTANCE` rows that no event resolves need a visible manual decision, not a silent resend.

**Files:**
- Modify: `src/lib/server/comm-operations.ts` (job functions)
- Modify: `src/lib/server/job-registry.ts`, `scripts/worker.ts`: recurring `communications.expirePlatformIntents` (realtime class, 30 s, bounded 200), `communications.reconcileAttempts` (operational, 60 s, bounded 200)
- Modify: `deploy/vps/.env.example`: document `COMM_UNKNOWN_MANUAL_AFTER` (commented, default 24h)
- Test (create): `tests/comm-reconcile.test.ts`; native in `scripts/lib/comm-outcome-check.ts`

**Interfaces:**
- `expirePlatformIntents(now, limit)`: `QUEUED`/`UNKNOWN_ACCEPTANCE` past `expiresAt` → `EXPIRED` (UNKNOWN keeps its history flag), `sealedPayload = null`.
- `reconcileAttempts(now, limit)`: finds `comm.attempt_result` rows whose intent is still `SENDING` for that generation (the service crashed after recording, before reporting) and applies the same transition as `outcome`; finds `UNKNOWN_ACCEPTANCE` older than `COMM_UNKNOWN_MANUAL_AFTER` (default 24 h) with no matching event and marks them "needs manual decision" (a flag, surfaced in p1-4.7). It never resends.

- [ ] **Step 1: failing tests.** Expired payload cleared; a recorded-but-unreported `ACCEPTED` result is applied once; an aged unknown is flagged, not re-queued; registry and worker stay aligned (extend `tests/job-registry.test.ts`).
- [ ] **Step 2–4:** implement, run, pass.
- [ ] **Step 5: Verify.** `npm test`; focused harness → 0.
- **Manual check:** none.

---

### Task P1-2.7: Service dispatcher, workload queues, attempt/result writes, outcome reporter, Redis-loss recovery (spec §3; P0 "Queues and provider budgets"; T08, T25)

**Why:** The service turns claims into sends with a durable record before and after each provider call. If Redis loses jobs, the SQL lease expires and the work is reclaimed, and the open-attempt rule stops a duplicate send.

**Files:**
- Create: `apps/communications/src/queues.ts` (BullMQ queues named `${COMM_QUEUE_PREFIX}-auth`, `-interactive`, `-transactional`, `-campaign`, `-events`, `-provisioning` on the comm Redis; registry exported for health)
- Create: `apps/communications/src/crm-client.ts` (signed calls using `signCommRequest` from contracts; timeouts 10 s; no retry on 4xx; typed with the contracts schemas)
- Create: `apps/communications/src/dispatcher.ts` (per enabled workload: loop `claim` → enqueue one job per claim with `jobId = claimId:generation` so a duplicate enqueue is a no-op → worker processes)
- Create: `apps/communications/src/send-pipeline.ts` (per job: `eligibility` recheck → fetch payload if platform → insert `comm.attempt` → provider send (adapter from p1-3) → insert `comm.attempt_result` → `outcome` report)
- Create: `apps/communications/src/attempts.ts` (the two inserts as `comm_service`)
- Create: `apps/communications/src/reporter.ts` (re-sends `outcome` for results without CRM acknowledgement after restart; bounded)
- Test (create): `tests/communications-service/dispatcher.test.ts`, `send-pipeline.test.ts`, `recovery.test.ts`; native `scripts/lib/comm-service-pipeline-check.ts` (real PG16 + fake CRM operations + fake provider)

**Interfaces:**
- Only workloads listed in `COMM_DISPATCH_WORKLOADS` are claimed. `events` is driven by the SQS loop (p1-3.3); `provisioning` has no jobs in P1 but is registered and visible in health (P0 §2 requires the registry/prefix/health to be visible).
- Order inside `send-pipeline` is fixed: the attempt row is committed **before** the provider call; the result row is committed **before** the CRM report. The network call is never inside a SQL transaction.
- Provider call has its own timeout (p1-3.1). Classification comes from the adapter's taxonomy.
- Worker concurrency per queue from `COMM_WORKER_CONCURRENCY` (placeholder until group 4).

- [ ] **Step 1: failing tests.**
  - `dispatcher.test.ts`: disabled workloads are never claimed; duplicate claim delivery → one BullMQ job (jobId); claim failure backs off without a tight loop.
  - `send-pipeline.test.ts`: eligibility refusal → no attempt, no send; attempt insert fails → no send; provider timeout after write → result `UNKNOWN_ACCEPTANCE`; crash simulated between send and result insert → on restart no second send (the CRM sees the open attempt at reclaim); CRM report fails → result row exists and `reporter` delivers it later.
  - `recovery.test.ts`: flush the fake Redis mid-run → leases expire → reclaim → messages with no attempt are sent once; messages with an open attempt end as `UNKNOWN_ACCEPTANCE`; no message is sent twice (count fake provider calls).
  - Native: the same scenario against real PG16 with the migrated `comm` schema, connecting as a generated `comm_service`-shaped login.
- [ ] **Step 2–4:** implement, run, pass.
- [ ] **Step 5: Verify.** `npx vitest run tests/communications-service`; `npm run typecheck:comm`; focused harness → 0.
- **Manual check (local):** run web and the service locally against a disposable DB with `COMM_SES_SEND_MODE=simulator` and the stand-in SES server from p1-3.2; create a platform intent by script; watch the log show claim → attempt → accepted → outcome, and the intent row reach `SENT` with a null payload.

---

### Task P1-2.8: Rate budget with reserved auth capacity and rolling 24-hour quota; fairness tests (spec §3, §7 Step 3; T03, T28)

**Why:** Separate queue names do not reserve provider capacity (P0 §2). SES quotas are a per-second rate and a rolling 24-hour count per account and region. Authentication must always have capacity that campaigns cannot consume.

**Files:**
- Create: `apps/communications/src/rate-budget.ts` (Redis token buckets on the comm Redis: a global bucket at `MaxSendRate`; non-auth workloads draw from a sub-bucket capped at `MaxSendRate − reservedAuthRate`; a rolling 24-hour counter per account+region; non-auth stops at `Max24HourSend × (1 − reservedDailyFraction)`; auth may use everything)
- Create: `apps/communications/src/ses-quota.ts` (reads `GetAccount` `SendQuota` every 5 minutes through the adapter; caches; readiness fails if never read while sending is enabled)
- Test (create): `tests/communications-service/rate-budget.test.ts`, `fairness.test.ts`

**Interfaces:** `reservedAuthRate = max(COMM_AUTH_RESERVED_RATE, COMM_AUTH_RESERVED_RATE_FRACTION × MaxSendRate)` and `reservedDailyFraction = COMM_AUTH_RESERVED_DAILY_FRACTION`, values per decision **Q8** (recommended: max(1/s, 20%) and 10%). `acquire(workload)` → `granted | wait(ms) | quota_exhausted`. A `quota_exhausted` non-auth job is delayed, never failed; an auth job waiting more than its `expiresAt` becomes `EXPIRED` through the normal path.

- [ ] **Step 1: failing tests.**
  - with `MaxSendRate=10`, saturate `transactional`/`campaign` with synthetic jobs → auth acquisitions still granted at ≥ the reserved rate; p95 auth wait in the simulation < 2 s (spec §21 target, simulation only, not a production claim);
  - non-auth stops at the daily non-auth cap while auth continues;
  - a stale `GetAccount` (no refresh for 15 min) halves non-auth throughput and keeps auth at its reserve;
  - `fairness.test.ts`: two tenants' synthetic jobs in one workload → neither starves (with the claim fairness from 2.4).
- [ ] **Step 2–4:** implement, run, pass.
- [ ] **Step 5: Verify.** `npx vitest run tests/communications-service`; `npm run typecheck:comm`. Record that these are simulations: real T28 evidence needs group 4 measurements and the real quota after production access.
- **Manual check:** none.
