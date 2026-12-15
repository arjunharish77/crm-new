# Communications P1: fixes for the CRM review findings

**Date:** 13 December 2026. **Input:** `reports/P1-CRM-REVIEW.md`, plus the coordinator's mid-task item RELEASE-1 (from `reports/WP-5-RELEASE-REPORT.md`, decision 2 / "pre-existing gap").

**State:** implemented locally and locally tested.
- Unit tests ran, and native checks ran on a disposable PostgreSQL 16.14 cluster (details at the end).
- Not reviewed, not committed, not normal-dev-applied, not deployed.
- No git write, no `npm install`/`npm ci`, no AWS/VPS/Docker. Nothing was sent.
- `apps/unnatividya`, the ledger and the handoff were not touched.

**Not redone (the coordinator had already fixed them):** I-2, I-3, I-4, and the `crm_intent` equality check of M-8. M-10 was fixed by the release agent.

| Finding | Result |
|---|---|
| I-1 | Fixed: suppression whatever the message status, late evidence recorded, UNKNOWN_ACCEPTANCE flagged before or at expiry |
| M-1 | Fixed: migration **0178** with indexes, and index-bounded discovery. `EXPLAIN` before and after below |
| M-2 | Fixed: the producer and the claim check use the contracts' normalization |
| M-3 | **Not implemented.** A concrete database fence is proposed below |
| M-4 | Fixed: settings mismatches and guard refusals are **held** (TRANSIENT + hold code + alert) |
| M-5 | Fixed: warn log, plus `needsManualDecision` when a double send is possible |
| M-6 | Fixed (small): an SES acceptance of an SMTP-sent intent is a conflict |
| M-7 | Not fixed: not small. Assessment below |
| M-8 (ageing part) | Fixed: only verified evidence counts |
| M-9 | Fixed: the database clock stamps the nonce expiry |
| RELEASE-1 | Fixed: a recorded UNKNOWN_ACCEPTANCE counts as an open attempt in claim, eligibility, payload and release (and in the outcome rule and expiry) |

---

## I-1. A late hard bounce or complaint on a closed intent now suppresses the address

### Changes in `src/lib/server/comm-projection.ts` (`decide`, new `recordLateEvidence`)

**Suppression.** The event may correlate to the intent, pass `verifyCandidate` and match the recipient hash, while `projectProviderEvent` returns `CONFLICT` (the message is QUEUED, FAILED, SUPPRESSED, CANCELLED or EXPIRED). In that case:
- `suppressionForEvent` is still applied, through the same `recordPlatformSuppression`;
- the insert and its platform audit row are written on the same transaction client.

A non-simulator `BOUNCE/PERMANENT` gives `HARD_BOUNCE`, and a `COMPLAINT` gives `COMPLAINT`. The rules for soft or undetermined bounces, delays and simulator events are unchanged.

**Late evidence.** For a **closed** message (FAILED, SUPPRESSED, CANCELLED, EXPIRED), the evidence is recorded and the status never changes. The update is fenced on the status that was read, and it records:
- `deliveryState`: the lattice join;
- `latestEventAt` and `latestEventType`: monotonic, using the same rule set, evaluated as if the message had been accepted;
- `acceptedAt`: `coalesce(acceptedAt, SES send time or occurredAt)`;
- `providerMessageId`: `coalesce(providerMessageId, event id)`.

An `EXPIRED` row with `errorCode = UNKNOWN_ACCEPTANCE_EXPIRED` also gets `needsManualDecision = false`, because the evidence answers its question.

QUEUED is not closed. Nothing on the message changes, the suppression is applied, and the next claim then marks it SUPPRESSED.

**Projection row.** It stays `QUARANTINED / STATUS_CONFLICT` (final, for manual review), with `matchedScope/Id` set.
- This is the "quarantine reason that does not skip suppression" option.
- The reason's documentation in `COMM_QUARANTINE_REASONS` and the file header now say so.
- WP-9 report §5 described quarantined rows as "never change any message". That no longer holds for `STATUS_CONFLICT` on a closed message.

**Logs.** `comm_projection_quarantined` now carries `matchedId` and `lateEvidenceRecorded`. A suppression on a conflict logs `comm_projection_platform_suppression` with `messageStatusConflict: true`. Logs carry ids and codes only.

### Flag before expiry (`comm-intent-jobs.ts`, `comm-operation-support.ts`)

**Rule (documented in code at `COMM_UNKNOWN_MANUAL_EXPIRY_MARGIN_SECONDS`):**
1. **Ageing (reconcile, every 60 s).** An UNKNOWN_ACCEPTANCE row is flagged `needsManualDecision` when it has waited `COMM_UNKNOWN_MANUAL_AFTER` (default 24 h) **or its `expiresAt` is within 15 minutes**, whichever comes first.
   - Example: a reset token lives 1 h, so its row is flagged no later than 45 minutes after it was created.
   - SYSTEM notices (24 h at most) are flagged 15 minutes before expiry.
2. **At expiry (expiry job and the stale-SENDING path).** A row that expires while UNKNOWN_ACCEPTANCE (or with an unresolved attempt) becomes `EXPIRED / UNKNOWN_ACCEPTANCE_EXPIRED` **with `needsManualDecision = true`**. It never expires silently. This covers a row that entered UNKNOWN inside the margin and expired before the next reconcile run.
3. A later provider event for it records the evidence and clears the flag (see above).

**Console** (`platform-comm-console.ts`, one SQL line, plus its test): the overview's "open manual decisions" now counts **every** flagged intent, not only those in UNKNOWN_ACCEPTANCE. That includes EXPIRED rows flagged at expiry and SENT rows flagged by M-5. The list's `manual=true` filter already selected on the flag alone.

**Still missing (unchanged gap from the P1-4.7 report):** the console's manual resolution action (`TREAT_AS_SENT` / `TREAT_AS_FAILED`). Flags can only be raised and seen.

### Proof
**Native: `tests/comm-projection-native.test.ts`, three new cases.**

1. **The review's reproduction, exactly:**
   - Seed: an `EXPIRED` intent (`UNKNOWN_ACCEPTANCE_EXPIRED`, flagged), an attempt with an `UNKNOWN_ACCEPTANCE` result, and a tagged `COMPLAINT` inbox row with the matching recipient hash.
   - Result: projection `QUARANTINED / STATUS_CONFLICT` and exactly **1** `PlatformEmailSuppression` row (`COMPLAINT`, `sourceInboxId` = the event).
   - **Exactly 1 audit row in the same transaction:** `xmin` of the suppression row equals `xmin` of its `PlatformAuditLog` row. The audit row is SYSTEM/JOB with no tenant and no address.
   - The intent stays `EXPIRED`, with `deliveryState COMPLAINED`, `latestEventType COMPLAINT`, `providerMessageId` set, `acceptedAt` = the SES send time and `needsManualDecision` false.
   - A replayed complaint adds no second suppression.
2. **FAILED (REJECTED recorded but SES accepted), CANCELLED, SUPPRESSED and QUEUED intents.** Each gets one suppression with its same-transaction audit row, and every status is unchanged. Closed rows record the delivery state and `acceptedAt`. The QUEUED row is untouched.
3. **No suppression** for a closed intent when the recipient differs (`RECIPIENT_MISMATCH`), the event is a simulator, or the bounce is soft.

**Native: `scripts/lib/comm-operations-check.ts`, both RLS modes.**
- The crash scenario now asserts `needsManualDecision = true` after expiry.
- New step: a 1 h auth UNKNOWN is not flagged after 10 minutes and **is** flagged at 50 minutes, even though an unverified `crm_intent`-tagged event exists. It is never re-queued.

**Unit: `tests/comm-review-fixes.test.ts`.** The expiry SQL sets the flag. The ageing SQL uses the margin parameter and verified evidence only.

**Mutation.** Disabling the conflict-path suppression made both I-1 native suppression tests fail (`2 failed | 17 passed`). The file was restored and `cmp`-identical.

---

## M-1. Projection discovery is bounded

### Migration `0178_comm_projection_discovery_indexes.sql`
`ls migrations` showed 0177 as the last file, so 0178 was free. The migration is additive, with indexes only, idempotent, and uses the house timeouts:
- `CommunicationEventProjection_created_idx ("createdAt")`: the high-water mark;
- `CommunicationEventProjection_new_idx ("inboxId") where status='PENDING' and "leaseExpiresAt" is null`;
- `CommunicationEventProjection_due_idx ("leaseExpiresAt","inboxId") where status in ('PENDING','FAILED','QUARANTINED') and "leaseExpiresAt" is not null`: QUARANTINED retries are now indexed;
- `CommunicationEventProjection_matched_idx ("matchedId") where "matchedScope"='PLATFORM' and status in ('PROJECTED','IGNORED_SIMULATOR')`: the M-8 lookup.

### `comm-projection.ts`
**Due retries:** a `union all` of two partial-index ranges.

**New rows, read in two steps:**
1. Read the **high-water mark**: the inbox `recordedAt` of the most recently created projection row, through the `createdAt` index and the inbox primary key.
2. Run an index range scan of `provider_event_recorded_idx ("recordedAt", id)` from **mark − lag** (default lag 15 minutes), probing the projection primary key for each row.

The mark is passed as a **bound value**, not a subquery. The first version used a subquery, and the planner still hashed the whole projection table: 24 ms, shown in the log. Discovery order is now `recordedAt` (the database time) instead of `receivedAt`.

**Backstop:** the old unbounded anti-join runs at most once an hour per worker process, and on a process's first run (`COMM_PROJECTION_FULL_SWEEP_INTERVAL_MS`). It catches a row whose insert transaction committed more than the lag after its `recordedAt`.

**Options:** `fullSweep` and `discoveryLagSeconds` were added for tests. No new environment setting.

### Proof
**EXPLAIN ANALYZE**, on a separate disposable database, with 500,000 inbox rows (`recordedAt` spread over 30 days) and 499,899 projection rows (1,000 QUARANTINED retrying, 50 of them due). "Before" means the old SQL with the 0178 indexes dropped inside a rolled-back transaction.

| Query | Before | After |
|---|---|---|
| Due retries | Parallel Seq Scan, 499,848 rows removed, **24.7 ms** | 2 × Index Only Scan (`new_idx`, `due_idx`), 7 buffers, **0.08 ms** |
| New rows | Parallel Hash Anti Join, seq scans on both tables, temp files, **176.8 ms** | mark: Index Scan Backward on `created_idx` + PK, **0.04 ms**; then Nested Loop Anti Join, Index Only Scan `provider_event_recorded_idx` (281 rows) × projection PK probes, **1.47 ms** |
| Backstop sweep (at most hourly) | — | 215 ms (the old anti-join) |
| M-8 verified-evidence lookup | — | Index Only Scan on `matched_idx`, **0.05 ms** |

**Native tests (new):**
- a row whose insert commits after newer rows were projected is missed by a zero-lag bounded query and found with the default lag;
- the backstop sweep finds a row below the mark;
- a retrying QUARANTINED row is rediscovered through the new range.

**Migration checks:**
- Migrating a fresh database twice: 0178 is applied once, then `Skipped`.
- `scripts/comm-p1-migration-roles-smoke.ts` now asserts 0178 is applied by the **non-superuser owner** in world B2, and the database stays HARDENED. It passed.
- New static test: `tests/comm-0178-indexes.test.ts`.

**Note on 0177:** 0177's `provider_event_crm_intent_idx` no longer serves a timer query after M-8. It stays, because migrations aren't edited once they may have run, and it costs only inbox inserts. A later migration could drop it.

---

## M-2. One normalization for every suppression check and write

**`src/lib/server/comm-intents.ts`** (minimal edit):
- `platformAddressHash` now returns `recipientHash(normalizeEmailAddress(address).normalized)` from `@comm/contracts/recipient-hash`. That is the same key the suppression writer (`comm-suppression.ts`), the console and the event intake use.
- So the producer's check at creation, and the claim and eligibility check (`isPlatformRecipientSuppressed`, used by `comm-rows.ts`), now match IDN domains (punycode) and a trailing dot.
- `normalizePlatformRecipient` also refuses an address the shared function can't key, for example `user@localhost`. Such an address could never be matched against suppression.

**Deliberately not changed:** the **stored** `recipient` stays trimmed and lower-case, as typed. Migration 0176's invitation policy checks `lower(btrim(u.email)) = recipient`, so storing the punycode form would refuse invitations for IDN users under RLS. The projection already hashes the stored recipient with the shared function.

**Behaviour change:** an intent whose recipient can't be normalized is now refused at creation (`PLATFORM_INTENT_INVALID`) instead of being created.

**Proof:**
- Unit: the producer key equals the writer key for `user@bücher.de`, `USER@Bücher.DE` and `user@example.com.`; the claim-time query carries the shared hash.
- Native (`comm-operations-check`, both modes): a QUEUED intent to `…@Bücher.de.` becomes SUPPRESSED at claim after a suppression was written by the punycode path, and creation for `…@bücher.de` and `…@xn--bcher-kva.de.` returns SUPPRESSED.

---

## M-3. Database fence for the service's attempt insert: proposed, not implemented

**Analysis.** The window is real but narrow:
1. Worker A has fetched the payload.
2. A pauses more than 20 s (the service's `deadline()` margin) before inserting its attempt.
3. Its lease expires, and claim B gets generation G+1 with a fresh payload.
4. A wakes, inserts its attempt and sends.

The CRM's open-attempt checks catch A only if A's insert commits before B's eligibility or payload call. RELEASE-1 (below) closes a neighbouring gap: A *recording* UNKNOWN_ACCEPTANCE after the reclaim. It does not stop A's send itself.

`pipeline.ts:195-213` already turns any `insertAttempt` error into `skip("ATTEMPT_INSERT_FAILED")` with no provider call, so a database refusal would stop A cleanly.

**Proposed fence** (a new migration):

```sql
create or replace function comm.attempt_claim_fence() returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare ok boolean;
begin
  if new.scope = 'PLATFORM' then
    select true into ok from public."PlatformMessageIntent" i
     where i.id = new."platformIntentId" and i.status = 'SENDING'
       and i."claimId" = new."claimId" and i."claimGeneration" = new."claimGeneration"
       and i."leaseExpiresAt" > clock_timestamp()
       and i."payloadConsumedAt" is not null            -- the payload was handed to THIS claim
     for key share;                                      -- same lock the FK already takes
  else
    select true into ok from public."CommunicationOutbox" o
     where o."tenantId" = new."tenantId" and o.id = new."outboxId" and o.dispatcher = 'COMM_SERVICE'
       and o.status = 'SENDING' and o."claimId" = new."claimId" and o."claimGeneration" = new."claimGeneration"
       and o."leaseExpiresAt" > clock_timestamp()
     for key share;
  end if;
  if ok is null then raise exception 'COMM_ATTEMPT_FENCE_LOST' using errcode = '42501'; end if;
  return new;
end $$;
revoke all on function comm.attempt_claim_fence() from public;
create trigger comm_claim_fence before insert on comm.attempt for each row execute function comm.attempt_claim_fence();
alter table comm.attempt enable always trigger comm_claim_fence;
```

**Races.**
- A reclaim needs `leaseExpiresAt <= clock_timestamp()` under the row lock. The fence needs `> clock_timestamp()`. So once a reclaim is possible, the stale insert is refused.
- `FOR KEY SHARE` doesn't wait for an in-flight `FOR NO KEY UPDATE` claim, but the committed row it reads still carries the expired lease, so it refuses anyway.
- What remains is a sub-millisecond boundary at lease expiry, and the CRM's open-attempt check covers it.

**Why it isn't implemented in this slice:**
1. **It needs a SECURITY DEFINER.**
   - `comm_service` has no right in schema `public`. G2 states "the service needs no rights on the CRM table", and FK checks run as the table owner. A SECURITY INVOKER trigger would refuse **every** insert.
   - A definer that reads public tables on the service's behalf grants no new privilege to `comm_service`. It does add a new owner-privileged code path triggered by the service. That is a change to the G2 trust boundary, which I don't think a review-fix slice should make without an owner/G2 decision.
   - The B06 runtime guard only flags *public-schema* definers, so a `comm`-schema definer would pass it. That is a reason to review it explicitly, not to skip the review.
2. **Ownership across the restricted-login release decides whether it works at all.**
   - The function's owner must bypass row security on `PlatformMessageIntent` and `CommunicationOutbox`. These tables have RLS enabled and not forced, so the owner must be the table owner or BYPASSRLS.
   - `harden-db-roles.sql` reassigns `public` objects to `crm_owner`, while `comm` keeps the migration login's ownership. That gives `crm_owner` in world B2, and an ops-SQL realignment in world A.
   - If the owner ends up without the bypass, the fence refuses every attempt and **all SES sending stops**. That fails closed, but it is an outage.
   - It must be proven in all three roles-smoke worlds (A, B1, B2) and after hardening before it ships.
3. **The I-3 lesson applies.** A definer owned by the migration owner can be replaced by that owner. Since the owner already owns the data, this adds no privilege, but the ops SQL that verifies `comm` should pin or check its definition (`md5(prosrc)`).

**Recommendation:** adopt the fence as a dedicated small migration together with roles-smoke worlds A/B1/B2 and the G2 note, before tenant mail (P2) at the latest.

---

## M-4. CRM/service settings disagreements are held, not failed

**Service, `apps/communications/src/ses/adapter.ts`:**
- **From mismatch** (`SES_FROM_NOT_APPROVED`), **Reply-To mismatch** (`SES_REPLY_TO_NOT_APPROVED`, including the CRM sending a Reply-To while the service has none) and **configuration set mismatch** (`SES_CONFIGURATION_SET_MISMATCH`) now return the `CONFIGURATION` class:
  - outcome **TRANSIENT**, `retryAfterSeconds` 300;
  - the `SES_CONFIGURATION` alert is raised;
  - `pauseSending: false`. The sender isn't latched, so correctly configured mail (for example the other category) still goes out.
- A From value containing control characters is still a permanent `REJECTED SES_REQUEST_INVALID`.
- **Guard refusals** of a recipient the CRM routed to SES now return outcome **TRANSIENT**, the reason as the error code, retry after 300 s, an alert, and are never sent. These are `SES_RECIPIENT_NOT_ALLOWED` (simulator or allowlist mode), `SES_LIVE_NOT_CONFIRMED` and `SES_LIVE_BLOCKED` (stale or blocked account snapshot).
- `SES_RECIPIENT_INVALID` (a bad address) and `SES_TEST_SET_RECIPIENT_NOT_ALLOWED` stay REJECTED.
- They are exported as `SES_GUARD_HOLD_REASONS` and `SES_SETTINGS_MISMATCH_HOLD_CODES`.

**CRM, `comm-operation-support.ts` `COMM_HOLD_ERROR_CODES`:** the six codes were added. A held message is re-queued without spending its attempt budget and expires per its intent.

**Tests:**
- `tests/comm-ses-hold-codes.test.ts` now imports both service lists and asserts every one is a CRM hold code (green).
- `tests/communications-service/ses/adapter.test.ts`:
  - the Reply-To case is held with an alert, and the next good message is still accepted;
  - From and configuration-set mismatches are held;
  - the control-character From is rejected;
  - simulator mode holds a real recipient, and no address appears in the logs.
- `sdk-smoke.test.ts`: the guard refusal is TRANSIENT and still makes no HTTP request.

**Behaviour change:** during `SES_CANARY` in allowlist mode, a reset for someone not on the service allowlist is now held and retried every 5 minutes until its token expires (ending EXPIRED), instead of failing at once. Each retry writes one `comm.attempt` row, one `attempt_result` row and one alert log line.

**Not done:** the ping-time settings hash cross-check, which was the review's alternative. Holding plus the alert covers the failure mode.

---

## M-5. Evidence of a possible double send leaves a signal

**`comm-rows.ts` `applyEvidence`** now calls `signalContradictingEvidence` whenever the decision is `CONFLICT` (OUTCOME_CONFLICT), or `SETTLED` with acceptance evidence for a closed message. Both the outcome route and reconcile go through it. It always writes a **warn log**:
- `comm_outcome_conflict` / `comm_outcome_accepted_after_close`;
- fields: scope, message id, attempt id, generation, row status, outcome, error code, `possibleDoubleSend`, `flaggedForManualDecision`.

The log is written through the new typed module `src/lib/server/comm-outcome-signal.ts`. Ids and codes are pattern-checked. The WP-5 files themselves still never call the logger, and their source guard test still holds.

`isPossibleDoubleSend` is true for a SENT row when:
- an ACCEPTED result carries another provider message id;
- an ACCEPTED result arrives for an **SMTP-routed** SENT intent (M-6);
- another attempt reports UNKNOWN_ACCEPTANCE while further attempts exist.

In those cases a platform intent is flagged `needsManualDecision` (CAS write, status unchanged), and the console counts it. Tenant rows have no such column yet (P2), so they get the log line only.

A plain late TRANSIENT or REJECTED report for a SENT message is logged but not flagged.

**Proof:**
- Unit: `isPossibleDoubleSend` truth table; an OUTCOME_CONFLICT writes the flag plus exactly one warn line, with no recipient in it; the non-double-send cases log without flagging.
- Native (both modes): the same-id duplicate isn't flagged, and a second ACCEPTED with another provider id gives `OUTCOME_CONFLICT`, unchanged `providerMessageId`, and `needsManualDecision = true`. The run's log shows the lines (ids and codes only).
- **Not added:** a metrics counter or alert route. The repo has no CRM metrics sink for this, so the log line is the alert hook.

## M-6. SES acceptance of an SMTP-sent intent

`decideFromEvidence` returns `CONFLICT` when the row is SENT on route `SMTP`. Before, it was a silent no-op that would have filled in the provider id. M-5 then flags it.

Proof: unit, and native (both modes: a forged ACCEPTED attempt on an SMTP-sent intent gives `OUTCOME_CONFLICT`, `providerMessageId` stays null, and the intent is flagged).

## M-7. Retention and erasure: assessed, not fixed

This is not small. It needs:
- a pseudonymization job for `PlatformMessageIntent.recipient` after N days, with an owner decision on N;
- a decision on whether intents and `comm.attempt` rows may ever be deleted. The append-only triggers and the FK without ON DELETE make an attempted intent, and so its `User`, undeletable today;
- a P2 plan for lead erasure (`privacy-postgres.ts` deletes `CommunicationOutbox` rows), which will fail on the FK once COMM_SERVICE attempts exist. The options are to pseudonymize the outbox row instead of deleting it, or to move the attempt FK to a tombstone.

Recommendation: track it with WP-4 follow-up 5 and decide before go-live. Nothing was changed.

## M-8. Ageing counts only verified evidence

The `reconcileCommAttempts` ageing step no longer trusts `e.tags ->> 'crm_intent' = i.id`, an unverified tag that could come from a quarantined row. It now counts only:
- a `CommunicationEventProjection` row `PROJECTED` / `IGNORED_SIMULATOR` with `matchedScope 'PLATFORM'` and `matchedId = i.id` (indexed by 0178);
- or an inbox event whose SES message id equals one recorded by this intent's own attempts (unchanged).

Proof:
- unit: the SQL text;
- native (both modes): an unverified tagged event doesn't stop the flag;
- `tests/comm-0177-indexes.test.ts` updated: it now asserts the tag lookup is gone.

## M-9. Nonce expiry stamped by the database clock

`rememberCommNonce` inserts `expiresAt = greatest(now() + TTL, least(caller value, now() + 2 × TTL))`, with TTL = `COMM_NONCE_TTL_SECONDS` (300). The purge compares with the same clock (`now()`). The result:
- a web clock running behind can't shorten a nonce's life;
- a clock running far ahead can't keep a row past 10 minutes.

The signature and `purgeAllExpiredCommNonces` are unchanged.

Proof:
- Unit: `tests/comm-internal-nonce.test.ts` (SQL and parameters; all I-4 loop tests kept).
- Native, extended `scripts/comm-internal-nonce-smoke.ts`, step 3b:
  - a caller clock 10 minutes behind still gives 295–300 s;
  - one a year ahead is capped at 595–600 s;
  - neither is purged;
  - all 5 checks pass.

## RELEASE-1. A recorded UNKNOWN_ACCEPTANCE counts as an open attempt

**Gap:** a stalled generation-G worker records `UNKNOWN_ACCEPTANCE` after a reclaim. Its own report is refused (`CLAIM_SUPERSEDED`), and claim, eligibility and payload looked only for *open* attempts, so G+1 could send a second copy.

**Change:**
- New helper: `isUnresolvedAttempt(e) = e.outcome === null || e.outcome === "UNKNOWN_ACCEPTANCE"` (`comm-operation-support.ts`).
- It is used through the existing open-attempt path (`writeUnknownAcceptance`, code `UNKNOWN_ACCEPTANCE_OPEN`, never claimed again) in:
  - **claim** (`settleBeforeClaim`): after the "current claim's recorded result" and "any ACCEPTED" checks, so acceptance evidence still wins and becomes SENT;
  - **eligibility / payload / release** (`withFencedRow`): an earlier generation's open or recorded-UNKNOWN attempt;
  - **release**: this claim's own recorded UNKNOWN also refuses with `UNKNOWN_ACCEPTANCE_OPEN` (row unchanged; the outcome operation settles it).
- Applied consistently in two more places, because the same gap would re-open there:
  - the outcome rule "non-acceptance while another attempt is open → UNKNOWN_ACCEPTANCE" (`decideFromEvidence`). Without it, G+1's TRANSIENT would re-queue the message;
  - the stale-SENDING expiry path, which gets `UNKNOWN_ACCEPTANCE_EXPIRED` plus the flag.

**Proof:**
- Unit (`tests/comm-review-fixes.test.ts`, scripted owner connection):
  - eligibility and payload of G+1 give `UNKNOWN_ACCEPTANCE_OPEN`, the row is written UNKNOWN_ACCEPTANCE, and no payload is read;
  - release is refused and the row is never re-queued;
  - own recorded UNKNOWN on release is refused with the row unchanged;
  - the outcome rule holds as UNKNOWN;
  - an earlier TRANSIENT does not block.
- Native, `scripts/lib/comm-operations-check.ts`, four new steps, **both `ENFORCE_TENANT_RLS` modes**:
  - eligibility, then no further claim;
  - payload (no `payloadConsumedAt`, so no second plaintext copy) and release;
  - claim after G+1 also died, giving no generation 3;
  - G+1's TRANSIENT outcome, held as UNKNOWN.
- **Mutation checks** (files restored `cmp`-identical each time):
  1. `isUnresolvedAttempt` reduced to `outcome === null`: **6 unit tests failed**, and the native check failed at the first RELEASE-1 step.
  2. Only the new claim-path branch removed: the native check failed at "claim after the newer claim also died: … no generation 3".

---

## Commands and results

**Environment:**
- Node from `/Users/arjunh/.npm/_npx/17533ff5f2b7389f/node_modules/node/bin`.
- PG16 binaries at `/opt/homebrew/opt/postgresql@16/bin`.

**Cluster:**
- `initdb` under `scratchpad/fix-pg`;
- port **55520**, `listen_addresses=127.0.0.1`, `unix_socket_directories=''`, loopback trust auth.

**Databases:** `comm_projection_fix`, `comm_projection_fresh`, `comm_explain_fix` and `console_fix`. For each, the target (`current_database()`, `inet_server_port()`) was asserted, then it was migrated with `BASE_SCHEMA_SQL_PATH=db-bootstrap/base-schema.sql node scripts/db-migrate-local.js`, with `DATABASE_URL` and `DIRECT_DATABASE_URL` set explicitly to it ("Checked 178 migration files", 0178 Applied). The ops check and the roles smoke generate and drop their own databases and roles.

**Teardown:**
- At the end there were 0 generated roles left.
- The cluster was stopped (`pg_ctl stop -m fast`) and `scratchpad/fix-pg` removed.
- Port 55520 was free.
- **The normal dev database was never used.**

**Logs:** `scratchpad/fix-logs/fix-*.log`.

| Command | Result |
|---|---|
| `COMM_PROJECTION_TEST_DATABASE_URL=… vitest run tests/comm-projection-native.test.ts` | **19/19**, run 3 times on `comm_projection_fix` and once on a fresh database |
| `LOCAL_POSTGRES_ADMIN_URL=… node --import tsx scripts/comm-operations-check.ts --run` | **PASS, 60 scenarios** (30 per mode) |
| `scripts/comm-internal-nonce-smoke.ts` | **5 checks passed** |
| `scripts/comm-p1-migration-roles-smoke.ts` (asserts 0178 by the non-superuser owner) | **PASS**, worlds A/B2/B1 |
| `scripts/platform-comm-console-native-check.ts` | **14/14** |
| Mutations RELEASE-1 (×2) and I-1 | each **failed** as expected; files restored, `cmp`-identical |
| `npx tsc --noEmit -p .` | exit 0 |
| `npm run typecheck:comm` | exit 0 |
| `npx eslint` on the 23 changed or new files | exit 0 |
| `npm run lint:crm` | exit 0 |
| `npm run env:check` | passes (64 CRM / 28 service settings; no new setting) |
| `npm run test:comm` | **38 files passed, 5 skipped; 464 tests passed** |
| Focused vitest (13 files, incl. `log-redaction-guard`, `comm-review-fixes`, `comm-wp5-operations`, `comm-release`, `platform-comm-console`, `comm-ses-hold-codes`, SES adapter and sdk-smoke) | **187/187** |
| Broad vitest run (the related-files list expanded to the suite, native URLs unset) | **459 files passed, 7 skipped; 5,780 tests passed, 0 failed** |

## Files

**New:**
- `migrations/0178_comm_projection_discovery_indexes.sql`
- `src/lib/server/comm-outcome-signal.ts`
- `tests/comm-review-fixes.test.ts`
- `tests/comm-0178-indexes.test.ts`
- this report

**Changed source:**
- `src/lib/server/comm-projection.ts`
- `comm-intent-jobs.ts`
- `comm-operation-support.ts`
- `comm-rows.ts`
- `comm-claims.ts` (released to me by the coordinator)
- `comm-outcomes.ts` (comment only)
- `comm-intents.ts` (two functions)
- `comm-internal-nonce.ts`
- `platform-comm-console.ts` (one SQL line, one comment)
- `apps/communications/src/ses/adapter.ts`

**Changed tests and scripts:**
- `tests/comm-projection-native.test.ts`
- `tests/comm-0177-indexes.test.ts`
- `tests/comm-internal-nonce.test.ts`
- `tests/comm-ses-hold-codes.test.ts`
- `tests/platform-comm-console.test.ts`
- `tests/communications-service/ses/adapter.test.ts`
- `tests/communications-service/ses/sdk-smoke.test.ts`
- `scripts/lib/comm-operations-check.ts`
- `scripts/comm-internal-nonce-smoke.ts`
- `scripts/comm-p1-migration-roles-smoke.ts` (asserts 0178)

**Not touched:**
- `packages/communication-contracts/**`: no new contract error code was needed;
- `apps/communications/src/dispatch/**` and `crm-client/**`;
- the release route;
- `scripts/comm-simulator-acceptance.ts`;
- ledger and handoff.

## For the coordinator
- **Release notes:**
  - migration 0178 (indexes only) must run before the new image;
  - M-4 changes held-versus-failed behaviour in canary and allowlist mode;
  - M-2 refuses unkeyable recipients at creation;
  - the console's manual-decision count now includes EXPIRED and SENT flagged rows.
- **Open:**
  - M-3: needs an owner/G2 decision on the definer fence;
  - M-7: retention decision;
  - the P1-4.7 manual resolution action (flags can't be cleared from the console yet);
  - an optional later migration to drop 0177's now-unused tag index.
- Records to update (not done; off-limits): LEDGER, HANDOFF, TRACEABILITY (D09 evidence: late suppression), and the WP-9 report §5 note about `STATUS_CONFLICT`.
