# P2/P3 review fixes: report

**Date:** 14 December 2026. **Work list:** [P2-P3-REVIEW.md](P2-P3-REVIEW.md) (4 Important, 10 Minor). **State:** implemented locally and tested locally, on disposable PostgreSQL 16 clusters and throwaway Redis instances. Not committed, not deployed. Nothing reached SES or AWS. The dev database was never used. The LEDGER and HANDOFF files were not touched; the coordinator records this slice there.

**Migration:** `0205_comm_tenant_payload_handed_out.sql` (0204 is left for the other agent). It adds two nullable columns to `"CommunicationOutbox"`:

- `payloadHandedOutAt` (M-1);
- `notBefore` (I-3).

Each column has a CHECK constraint (added `not valid`, then validated). The file is idempotent. In the 3F, 3I, 3N and DNC end-to-end runs it was applied by the non-superuser owner after hardening, and the databases stayed HARDENED. A second run of the file inside one transaction is a no-op.

**Release order:** apply 0205 before the CRM image. The claim reads `payloadHandedOutAt`, and the send intent writes `notBefore`.

**Files changed:**

- **Source:** `comm-operation-support.ts`, `comm-claims.ts`, `comm-outcomes.ts`, `comm-rows.ts`, `comm-projection.ts`, `comm-intent-jobs.ts`, `comm-readable.ts` (new), `comm-reputation.ts`, `comm-credit-reconcile.ts`, `comm-send-intent.ts`, `comm-email-routing-send.ts`, `communications.ts` (`routedTiming` plus the two routed calls), `communication-campaign-execution.ts`, `communication-campaign-followups.ts`, `contact-flags.ts`, `comm-preferences.ts`, `comm-senders.ts`, `communication-senders/constants.ts`, `automation-engagement.ts` (a constant and a comment).
- **Database role files:** `scripts/db-migrate-local.js`, `deploy/vps/sql/harden-db-roles.sql`, `deploy/vps/sql/check-db-roles.sql`, `scripts/db-restricted-login-smoke.ts`, `scripts/db-setup-tenant-role-local.js`.
- **End-to-end and check scripts:** `comm-wpj-send-intent-e2e.ts`, `comm-campaign-execution-e2e.ts`, `comm-campaign-ab-resend-e2e.ts`, `automation-engagement-e2e.ts`, `comm-two-tenant-isolation-check.ts`, `comm-operations-check.ts`, `dnc-flags-native-check.ts`.
- **Tests:**
  - new: `tests/comm-p2p3-review-fixes.test.ts` and `tests/append-only-lists.test.ts`;
  - updated: `tests/comm-sender-routes.test.ts` and `tests/dnc-contact-flags.test.ts`.

**Off-limits files:** none was touched. That covers the WP-3O UI, provisioning, the WP-3P load script, tenant branding, `job-registry.ts`, `scripts/worker.ts`, `apps/unnatividya` and `apps/communications`.

---

## Important

### I-1. Tenant comm reads moved to the CRM owner pool

**Change.**

New `tenantEvidenceReader(tx)` in `comm-operation-support.ts`:

- With `ENFORCE_TENANT_RLS=true`, the tenant transaction runs on the restricted login, so the evidence is read on `getPool()` instead. That is the CRM owner login, which holds `comm_admin_grant_crm_reader`, as the platform path and the projection do.
- Otherwise the tenant transaction is already on the owner login, and the read stays on it. This avoids taking a second connection from the same pool, which could self-deadlock the pool.

Where it applies:

- `attemptEvidenceForRow` uses it for TENANT scope. That covers the claim (`claimTenant`), `withFencedRow` (eligibility, payload and release) and the outcome/reconcile re-read.
- `comm-outcomes.ts` uses it for the tenant `attemptEvidenceById`, in both `reportCommOutcome` and `applyRecordedOutcome`.
- The tenant row's own lock, checks and writes stay in the exact-tenant transaction.

Other `comm.*` reads in the code were checked:

- projection, timeline, reputation, platform health, suppression list, reconcile discovery, ageing discovery: all already on the owner pool;
- expiry: its evidence read is platform only.

**Ordering, documented in `tenantEvidenceReader`.**

1. The caller locks the row `for no key update` first, and reads the evidence after that.
2. The 0183 fence takes FOR SHARE on the message row and holds it until the service's attempt transaction commits. FOR SHARE conflicts with FOR NO KEY UPDATE.
3. So every attempt that passed the fence has committed before our lock is granted:
   - the claim's `skip locked` skips a row whose attempt is still in flight;
   - the fenced operations wait for it.
4. No new attempt can be inserted while we hold the lock.
5. A READ COMMITTED statement on the owner pool, issued after the lock, therefore sees exactly the row's attempts.
6. `attempt_result` rows are not row-fenced. They are missed exactly as a statement on the tenant transaction would miss them. Outcome and reconcile apply them.

The unit test asserts the order: lock, then evidence read, then write.

**Tests changed to the real deployment shape.**

- The four end-to-end scripts now grant `comm_admin_grant_crm_reader` to the CRM app login only, and assert `has_schema_privilege(<runtime>, 'comm', 'USAGE') = false`.
- I also removed the runtime grant from:
  - `comm-operations-check.ts`, which now asserts that the runtime login has no USAGE;
  - `dnc-flags-native-check.ts`.
- `comm-two-tenant-isolation-check.ts`:
  - now runs without the runtime reader grant by default (`--with-comm-reader` reproduces G-W1);
  - is extended through 0205.

**Proof.**

| Run | Result |
|---|---|
| `comm-wpj-send-intent-e2e.ts`, both RLS modes, whole chain through 0205 (default cutoff raised from 0192) | **30/30 PASS** (28 old checks plus 1 new review-fix check per mode) |
| `comm-campaign-execution-e2e.ts` (ENFORCE=true, its only mode) | **17/17 PASS** |
| `comm-campaign-ab-resend-e2e.ts`, ENFORCE true and false | **12/12 PASS each** |
| `automation-engagement-e2e.ts` (WP-3N), ENFORCE true and false | **11/11 PASS each** |
| `comm-two-tenant-isolation-check.ts` (reader OFF, 0171…0205) | **89 tables, 0 failing checks, 0 seed failures.** The runtime login has no comm schema usage ("denied" on every comm table). |
| `comm-operations-check.ts --run` (WP-5) | **60/60 PASS**, both modes, no runtime reader grant |
| `dnc-flags-native-check.ts` | **20/20 PASS**, both modes, no runtime reader grant |

Unit tests (`comm-p2p3-review-fixes.test.ts`):

- restricted mode: the runtime connection throws on any `comm.` SQL, and the release still succeeds, with every comm read on the owner pool;
- owner mode: the read uses the transaction itself;
- an open attempt read on the owner pool still refuses the release.

**Not done.** The phase F option of real tenant policies on `comm.attempt` was not built. It is not needed now.

### I-2. Recipient bound to the record; Do not Email across the mailbox

**Change.**

- **Binding in `comm-send-intent.ts`:**
  - When a recipient names a record, `to` must equal that record's email. For an opportunity, that is its linked lead's email.
  - The comparison uses P1's recipient-hash normalisation, through `normalizeRecipientForHash`.
  - On a mismatch the recipient is refused with `RECIPIENT_RECORD_MISMATCH` (422).
  - The check runs in phase A, before eligibility. In phase C it runs again on a fresh, workspace-wide read of the lead's email (`recordEmailNow`), because the email may have changed in between.
- **The API-key leak:** an API key can now only email a lead's fields to that lead's own address.
- **Do not Email across the mailbox (`contact-flags.ts doNotEmailFact`, coordinator ruling):** the address-wide check now runs even when a record is given. A Do not Email flag on any lead in the workspace with that address refuses the email. This applies to:
  - WP-J intent and claim;
  - the legacy B10 enqueue and claim;
  - the routed path;
  - all of them through the shared fact.
- **Routed legacy path (`comm-email-routing-send.ts`):**
  - A system producer can name a record but write to a different address, for example an automation's "notify sales about this lead" step. Such a message is retried once without the record. It gets no timeline entry on that lead, no record fields, and Do not Email is checked address-wide.
  - A person's send keeps the refusal. The legacy composer already requires the record's own address (`record-contacts.ts`).
  - The legacy B10 enqueue is otherwise unchanged. Its Do not Email bypass is closed by the address-wide fact, and it has no API-key path.

**Proof.**

- WP-J end to end, new check, both RLS modes:
  - a send naming lead L with someone else's address is refused `RECIPIENT_RECORD_MISMATCH`, with nothing half-written;
  - a flagged duplicate lead with the same address (stored in upper case) refuses a send naming the unflagged lead, with `DO_NOT_EMAIL`.
- The existing record-template send still renders, because the recipient matches.
- Unit tests:
  - normalisation cases;
  - the stable code;
  - phase A and C order (checked against the source);
  - the routed system retry without the record;
  - `dnc-contact-flags.test.ts` updated: a duplicate's flag now blocks.
- The DNC native check was updated for the ruling: a team member's manual flag on a same-address lead still blocks until it is cleared.

### I-3. The routed legacy path: `scheduledAt` and idempotency

**Choice: a "not before" on the send intent.**

- New optional request field `notBefore`:
  - accepted only for the WORKFLOW and CAMPAIGN entry points (`INVALID_REQUEST` for a person or an API key);
  - at most 90 days ahead.
- The outbox row gets:
  - `nextAttemptAt = greatest(db now, notBefore)`, so the claim discovery's due predicate waits for it;
  - `expiresAt = that time + TTL`;
  - the new `notBefore` column.
- `notBefore` is not part of the request hash, so a retried producer whose delay was recomputed gets its existing message back.
- The daily credit reconciliation counts a RESERVED reservation as stale from `notBefore`, not from its creation. Drip steps days ahead are not flagged.

The alternative was to keep delayed items queued and route them when due. That would have meant changing the B10 worker, and it was not chosen.

**Callers.**

- `communications.ts routedTiming(input)`:
  - a future `scheduledAt` becomes `notBefore` (legacy drip steps at +delay, the B10 final-failure fallback's `delayMinutes`);
  - the producer's step identity is passed on (`step:<stepOrder>`, or `fallback:<source outbox id>`).
- `routedLegacyIdempotencyKey`:
  - when the producer gave no key, derives `lg.<sha256(source type, source id, record, step, recipient)>`;
  - producers without a natural identity (a person's composer send) get no key;
  - the automation steps already pass their own key.

**Why a key and not the caller's transaction.** This is documented in `routedTiming` and `routedLegacyIdempotencyKey`.

- `createSendIntent` writes the sealed snapshot to storage between its two transactions, so it cannot join the caller's transaction.
- With a key, a caller that rolls back after the intent committed (the legacy launch's per-recipient transaction) and then retries reaches the same key, and gets the already-queued message back as a duplicate.
- If the re-rendered content differs on the retry, the result is `IDEMPOTENCY_KEY_REUSED`. That person is marked FAILED and nothing is sent twice.

**Proof.**

- WP-J end to end, both modes:
  - a WORKFLOW intent with `notBefore = now + 2 h` gets `nextAttemptAt = notBefore`, the `notBefore` column set, and an expiry of exactly `notBefore` + 3 days;
  - it is not claimed before that time, and is claimed once due.
- Unit tests:
  - `routedTiming` cases;
  - key stability and variation;
  - the routed call carries both `notBefore` and the key;
  - a person or API key passing `notBefore` is refused, as are past-horizon and malformed values;
  - the insert SQL (checked against the source).

**Not done.**

- No end-to-end run of the legacy campaign launch on an SES-routed workspace; the pieces are unit-tested.
- The pool-pressure concern (a routed call borrows a second connection while the caller holds one) is documented, not removed.

### I-4. Readability probes no longer raise

**Change.**

- New `src/lib/server/comm-readable.ts`, with `commReadableProbeSql` and `commTablesReadable`. It is the coordinator's CASE pattern:
  1. `pg_namespace` row exists;
  2. `has_schema_privilege` USAGE;
  3. only then `to_regclass`;
  4. only then `has_table_privilege`.
- Table names are validated.
- Used by:
  - `comm-reputation.ts inboxReadable`;
  - `getAccountSendingStatus`, moved onto the shared helper;
  - `comm-credit-reconcile.ts`.
- A search found no other `to_regclass('comm.` probe in `src` or `apps`. `comm-platform-health.ts` already checks USAGE first.

**Proof.**

- Native probe on a disposable PG16 with the full chain through 0205, as a login without comm USAGE:
  - the review's old probe raises `permission denied for schema comm`;
  - the new probe answers false;
  - it answers true for a reader, and false for a missing table.
- Without the grant:
  - `findCreditMismatches` returns `attemptChecks: "UNAVAILABLE"` instead of raising;
  - `getAccountSendingStatus` answers `readable: false`.
- With the grant, `findCreditMismatches` returns `"RAN"`.
- Unit tests check the CASE order, and that no unguarded probe is left (checked against the source).

**Not done.** The suggested "reputation inputs incomplete" notice on Email health was not added, because it is UI.

---

## Minor

### M-1. Tenant release refused after the payload

**Change.**

- Migration 0205 adds the `payloadHandedOutAt` column.
- The tenant payload sets it once per claim, on the database clock.
- `writeRow` clears it on a new claim and sets it on acceptance.
- `releaseCommClaim` refuses `PAYLOAD_CONSUMED` while it is set, as for platform claims, and the lease is kept.
- A repeated fetch by the same claim still gets the same stored snapshot. It is not a re-render, and the attempt fence still refuses a second attempt.

**Proof.**

- WP-J end to end, both modes: payload fetched, column set, release refused `PAYLOAD_CONSUMED`, row still SENDING.
- Unit tests: the refusal with nothing written; the SQL that sets and clears the column.

### M-2. Late acceptance of an expired UNKNOWN tenant message

**Change.**

- `comm-projection.ts`: when a provider event lands on an `EXPIRED` / `UNKNOWN_ACCEPTANCE_EXPIRED` tenant row, the late-evidence branch now calls `settleTenantCredits(..., "SENT")` in the same transaction. A HELD hold is resolved as accepted, which captures the credit.
- `comm-rows.ts applyEvidence`: an ACCEPTED attempt result for such a row (status SETTLED) is resolved the same way.
- A row expired from QUEUED was already released, and is still left to the reconciliation (`RELEASED_BUT_ACCEPTED`).

**Proof.**

- WP-J end to end, both modes:
  - claim, UNKNOWN outcome, expired (`UNKNOWN_ACCEPTANCE_EXPIRED`, HELD, flagged);
  - then a DELIVERY event: the row stays EXPIRED and the flag is cleared;
  - the reservation ends `CAPTURED` (1 captured, 0 released).
- Unit tests:
  - `resolveHold(accepted)` for the expired-UNKNOWN row;
  - no credit change for a plain EXPIRED row;
  - the projection branch (checked against the source).

**Not done.** The tenant-side console resolution action, P1-4.7 for tenant rows, is not trivial: `platform-comm-resolution.ts` refuses tenant scope, and the action would need a tenant-aware UI and audit. It is left as reported in WP-J and WP-L. A tenant UNKNOWN row with no later evidence still keeps its credits HELD until a person acts.

### M-3. Requests accepted while tenant dispatch is off

**Change.**

- `expireCommIntents` now expires tenant QUEUED and UNKNOWN rows whatever `COMM_TENANT_DISPATCH_ENABLED` says. RESERVED credits are released at expiry.
- Every intent row already carries an `expiresAt`: the 3-day default TTL, or from `notBefore`.
- Reconcile and ageing stay behind the flag.

**Proof.** A unit test with dispatch off expires a due tenant row and releases its credits. The existing review-fixes test still passes.

**Not done.** Refusing at intent with `TENANT_SEND_DISABLED` while dispatch is off was not added, because expiry already releases the credits. Adding the dispatch flag to WP-N's readiness list is left to the coordinator.

### M-4. Idempotency keys namespaced per entry point

**Change.**

- `storedIntentIdempotencyKey(entryPoint, key)` stores keys as `<namespace>:<key>`. The namespaces are:
  - `ui` (individual sends);
  - `bulk`;
  - `wf` (workflow);
  - `api`;
  - `cmp` (campaigns).
- An API key can therefore never occupy a campaign key, a workflow key or a legacy key. LEGACY rows store raw keys.
- The campaign engine (`linkChunk`, `existingKeys`) looks rows up by the `cmp:` key, and accepts only rows whose `campaignRunId` is its own run or null.

**Proof.**

- WP-J end to end: the same caller key from INDIVIDUAL and from WORKFLOW gives two messages, stored as `ui:…` and `wf:…`.
- 3F (crash recovery by key, splits) and 3I/3N pass with the namespaced keys.
- Unit tests check the namespacing.

### M-5. Append-only lists in sync

**Change.**

- One list of 18 tables. The previous 15 plus:
  - `CommunicationDomainCheck`;
  - `CommissionLedger` and `GamificationPointsLedger`. These two had unconditional no-change triggers since migrations 0003 and 0006 and the base schema, but were in none of the lists.
- The list is the same in `db-migrate-local.js` (`APPEND_ONLY_TABLES`), `harden-db-roles.sql`, `check-db-roles.sql` and `db-restricted-login-smoke.ts`.
- G-W2: `db-setup-tenant-role-local.js` is now driven from `APPEND_ONLY_TABLES` (requiring it does not run it).
- New `tests/append-only-lists.test.ts`:
  - derives the set from every migration and the base schema: `before update or delete` triggers, including the `foreach … array[...]` form;
  - excludes, with reasons, the guards that allow some changes: suppression lift, unused price-version delete, snapshot retention;
  - fails if any of the five places diverges.

**Note.** Revoking UPDATE/DELETE on the two ledgers changes nothing functional, because their triggers already refuse. The demo wipe disables the trigger as the table owner, and the owner keeps full rights under the harden script.

**Proof.**

- `tests/append-only-lists.test.ts` 5/5, plus the runner, harden-script and audience-owner tests (41 in all).
- `db-restricted-login-smoke.ts` PASS on PG16: hardening with the new list, HARDENED, idempotent, rollback and re-harden.
- The isolation check shows the runtime login has `select/insert` only on `CommunicationDomainCheck`.

### M-6. "I unsubscribed by mistake" limited to the person's own unsubscribe

**Change.**

- `RECIPIENT_UNSUBSCRIBE_SOURCES` = `PREFERENCE_PAGE`, `ONE_CLICK`, `LEGACY_LINK`.
- `recipientCanUndoUnsubscribe` is pure. Undo is allowed only when every opt-out is the recipient's own, and every active UNSUBSCRIBE suppression comes from one of those sources.
- Both the page's `canUndo` and the undo action use it.
- The undo UPDATE lifts only suppressions from those sources. Migrated (0181), staff-entered or system suppressions are never lifted.
- Flags were already limited to the person's own opt-out references.

**Proof.** Unit tests cover the decision matrix and the restricted UPDATE (checked against the source). The DNC native one-click and undo check still passes.

### M-7. Reply-To confirmation rate limits

**Change.**

- Rolling 24-hour caps, counted from the audit trail. Every request, new or resend, writes `COMMUNICATION_REPLY_TO_REQUESTED`. The caps:
  - **workspace:** 20;
  - **requester:** 10;
  - **target mailbox:** 5, on top of the existing one-a-minute resend rule.
- The count runs under the existing per-workspace advisory lock.
- New code `REPLY_TO_DAILY_LIMIT_REACHED` (429), with a message.
- The limits are in `SENDER_LIMITS`.

"Per sender" is read as per requesting person: the Reply-To request API takes an address, not a sender identity.

**Proof.**

- `comm-sender-routes.test.ts`: each cap refuses with no hook call; under the caps the request is accepted (16/16).
- The counts query runs natively on the real `AuditLog`.

**Not done.** The suggested audit-based alert was not added.

### M-8. Campaign leases on the database clock

**Change.**

- `RUN_COLUMNS` returns `coalesce("leaseUntil" > clock_timestamp(), false) as "leaseLive"`.
- `prepareChunk` and `completeRunIfSettled` use it instead of comparing `leaseUntil` with `Date.now()`.
- Provisioning was not touched (another agent owns it).

**Proof.** A unit check against the source finds no app-clock comparison left. 3F/3I/3N pass, including the stall, takeover and crash scenarios.

### M-9. Budget overshoot with concurrent runs

**Change.**

- `lockRunBudgetFamily` takes a transaction-scoped advisory lock per budget root. `prepareChunk` takes it when the version has a budget, before it reads the budget, and holds it until the frozen chunk commits.
- `creditsUsedByRunFamily` now adds one credit per recipient of the family's SENDING chunks (frozen, intent not yet linked).
- So two runs of one family can't size chunks past the cap together.
- In the brief window where a chunk's intent has committed but the chunk is not yet linked, both are counted. That errs on the safe side: the next chunk is smaller.
- Lock order: the run row first, then the family lock, then the allowance lock, then the ledger locks.

**Proof.**

- Unit tests: the sum includes pending chunks; one lock key per root.
- Natively, the queries run on the real schema.
- 3F's budget-cap check (120 credits gives 120 messages) and 3I's resend-under-remaining-budget check pass.

**Not done.** No concurrent two-run race test natively.

### M-10. Engagement triggers fired before a later link burst

**Documented, no behaviour change.**

- `ENGAGEMENT_SETTLE_SECONDS_DEFAULT = 30` in `automation-engagement.ts`, with the reasoning.
- A burst flags the earlier clicks at most `LINK_BURST_SECONDS` (5 s) after the first click. The engagement cursor reads only events at least 30 s old, so a click trigger sees the automated flag before it fires.
- A unit test asserts that the default stays above `LINK_BURST_SECONDS`.

**What remains.** A run already started is not undone if an operator lowers `settleSeconds` below 5 s, or if a burst flag lands later than the settle window.

---

## Static checks and suites

All run with Node from `/Users/arjunh/.npm/_npx/17533ff5f2b7389f/...`. Logs are under the scratchpad as `rf2-*.log`.

| Check | Result |
|---|---|
| `npx tsc --noEmit -p .` | **0 errors** (no stale `.next/types` errors appeared this time) |
| `npm run typecheck:comm` | clean |
| eslint, the 33 changed files | clean |
| `npm run lint:crm` | clean |
| `npm run env:check` | 70 + 30 settings documented |
| `npm run test:comm`, with PG16 + Redis | **48 files, 564 passed**, 8 skipped |
| Related suites (`comm- dnc- automation communication- wp3m platform-comm marketing- append-only db-migrate harden-db-roles log-redaction-guard job-registry worker`) | **140 files, 1,941 passed**, 23 skipped (native, env-gated) |
| `tests/log-redaction-guard.test.ts` | 4/4 |
| Full vitest | **556 files passed, 7,264 tests passed**, 67 skipped. **2 failed**, both in `tests/provider-secrets-at-rest.test.ts`: the provider upsert raises `COMMUNICATION_PROVIDER_UPSERT_FAILED`. This is the pre-existing failure the P3 LEDGER lists for the final gate. It is in code this slice did not touch. |

**Disposable infrastructure.**

- One PG16 cluster under `scratchpad/rf2-pg`, loopback, `unix_socket_directories=''`. It was restarted on each script's allowed port: 55641 (WP-J), 55721 (3F), 55741 (3I), 55781 (3N), 55811 (WP-O), 55731 (DNC, the restricted-login smoke, probes, `test:comm`).
- Redis on 6397, 6398, 6399, 6400 and 6401.
- Each run ended with 0 generated databases and roles left.
- Afterwards the cluster was stopped and deleted, Redis was shut down, the storage folders were removed and every port was checked free.

## For the coordinator

- **LEDGER/HANDOFF entry to write:** a review-fixes slice with migration 0205.
- **Release:** apply 0205 before the image.
- **B2-6:** the runtime login now needs no comm grant at all. That confirms G-W1. The app login (`crm_app`) still needs `comm_admin_grant_crm_reader` after hardening, as before.
- **Behaviour changes to tell the owner about:**
  1. Do not Email on any same-address lead blocks the mailbox (the ruling).
  2. A send that names a record must go to that record's email. A routed automation that notifies staff about a lead is sent without the record link.
  3. Reply-To confirmations are capped per day.
  4. The two ledgers joined the append-only lists.
- **Open items:**
  - the tenant console resolution (M-2);
  - `TENANT_SEND_DISABLED` at intent, and the dispatch flag in WP-N readiness (M-3);
  - the Email health "inputs incomplete" notice (I-4);
  - a native concurrent budget race (M-9).
