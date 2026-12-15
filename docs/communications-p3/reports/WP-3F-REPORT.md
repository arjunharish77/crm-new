# P3 WP-3F (campaign execution): report

**Date:** 14 December 2026.

**Scope:** P3_PLAN §5 WP-3F, §6.5 (dispatch, backpressure, fairness, stalled runs), §6.8 (budget and recipient caps), §6.17 (credits in campaigns); spec §14 (runs, chunked dispatch, pause/cancel that stop pending work only, completion states). It also covers two coordinator follow-ups received during the work (§6).

**Owner decisions applied:**
- **Q11** (unlimited resends): resend runs are WP-3I. Nothing here limits or creates them (§8).
- **Q12/Q13:** reputation state and warm-up are re-checked at run start and before every chunk (WP-3K `checkSendingAllowance`). The warm-up allowance bounds the chunk size.
- **Q14:** there is no default frequency limit, so none is added.
- **14 Dec, "Do not Email":** per-purpose consent is no longer required. Run start doesn't require a purpose. Per-recipient eligibility is the shared WP-H loader, which the send intent calls for every recipient at intent and again at claim. WP-3F has no copy of it. `DO_NOT_EMAIL` excludes the recipient, not the chunk, and is counted as `skippedDoNotEmail` in the run counts.

**State:**
- **Implemented and tested locally.** That covers unit tests and a native end-to-end check: disposable PostgreSQL 16.14, a throwaway Redis, the **real communications service**, and a loopback SES stand-in. The cluster, Redis and storage were removed afterwards (DB/role count 0:0).
- **Not** reviewed, committed, normal-dev-applied, deployed or production-activated.
- **Nothing reached SES.** Every SendEmail went to the loopback stand-in.
- No git write, `npm install`, AWS, VPS or Docker.
- `apps/unnatividya`, `apps/communications/**`, `packages/communication-contracts/**`, `comm-rows.ts`, `communications.ts`, `job-registry.ts`, `scripts/worker.ts`, the timeline work, the LEDGER and the HANDOFF were not touched.
- `comm-send-intent.ts` got only the small change the coordinator allowed (§6.1).

## 1. Design

### 1.1 Run lifecycle

**DUE → start.** `startDueCampaignRuns` picks `DUE` runs whose `releaseAt` has passed (WP-3E's `MarketingCampaignRun_due_idx`), skipping campaigns that are PAUSED. Each run is handled in its own workspace transaction, `FOR UPDATE SKIP LOCKED`. It re-checks, in this order:

| # | Check | Result if it fails |
|---|---|---|
| 1 | Campaign state: SCHEDULED, APPROVED or RUNNING (RUNNING covers a launch's run); a PAUSED campaign's run stays DUE | other states → run `CANCELLED` (`CAMPAIGN_NOT_STARTABLE`) |
| 2 | Staleness under the Q8 policy (`decideOccurrence`). The grace counts from the end of quiet hours for a run they delayed | `SKIPPED`. A one-time campaign with nothing left → WP-3H `failMissedOneTimeCampaign` |
| 3 | `runStartChecks`: WP-3H `recheckRunApprovalForRun` (still approved, run version = approved version, hash, complete levels) | `HELD` with that reason |
| 4 | `runStartChecks`: MARKETING module on | `HELD` |
| 5 | `runStartChecks`: the WP-A gate `decideTenantCommunicationGate` with the **CAMPAIGN** entry point (emergency stop, workspace active, EMAIL + BULK + CAMPAIGNS keys, enforced reputation of the workspace and the sender's domain) | `HELD` |
| 6 | `runStartChecks`: WP-3K `checkSendingAllowance` (reputation state). A full warm-up cap is not a hold; dispatch waits for it | `HELD` |
| 7 | `runStartChecks`: a credit account and a price in force (an unknown price is never free) | `HELD` |

A run that is held or skipped notifies the campaign's author and submitter, and writes a run-history row. When the run starts:
- the campaign moves SCHEDULED/APPROVED → RUNNING through the one guarded transition function (new system action `occurrence_started`);
- the run → `PENDING`;
- WP-3D's expansion job then expands it.

**Launch ("send now").**
- The `launch` action is enabled: the old `EXECUTION_NOT_AVAILABLE` refusal is removed from the pure guard.
- Before anything changes, it runs the same `runStartChecks` in the person's transaction. A failure gives 422 `VALIDATION_FAILED` with `errors: [reason]` and leaves the state as it was.
- On success the campaign → RUNNING and one `DUE` run is created:
  - idempotency key `launch:<campaign>:<version>`, so one launch per approved version;
  - the launcher is the execution owner;
  - `releaseAt` is the end of quiet hours, if now is inside them.
- A one-time campaign's schedule is cleared, so the scheduler can't start a second run.

**EXPANDING → DISPATCHING** follows the WP-3D contract:
- the move happens only when `cursor.phase = "EXPANDED"`, inside the dispatcher's claim, and is written to the run history;
- HELD runs are never claimed.

**Completion (`completeRunIfSettled`).** A run is complete when all of these hold:
- nothing is left to dispatch: no `READY` eligible rows, or dispatching was stopped;
- no chunk is open;
- no message of the run is `QUEUED` or `SENDING`.

The outcome follows spec §14 (pure `decideRunOutcome`):

| Outcome | When |
|---|---|
| **COMPLETED** | Every eligible recipient was dispatched, and nothing failed for a system, budget, cap or provider reason. Recipients refused for eligibility, suppressed or cancelled at claim, or cancelled by a pause don't count |
| **PARTIAL** | Budget, credits, provider failure, expiry, or recipients never dispatched |
| **FAILED** | Any of: a campaign-level fault or a failing streak with no acceptance; nothing could be dispatched at all; every message rejected |

- `counts` keeps WP-3D's expansion counts and adds `dispatched`, `accepted`, `unknownAcceptance`, `failed`, `suppressedAtSend`, `cancelledAtSend`, `notDispatched`, `refusedAtIntent`, `chunks`, `creditsCaptured`, `creditsReleased`, `creditsHeld` and `skippedDoNotEmail`.
- `reasons.refusedAtIntent` holds counts by code.
- When the campaign's last active run ends, the campaign follows through the guarded function: `run_completed` / `run_partial` / `run_failed`, or `occurrences_remain` (→ SCHEDULED, keeping the next occurrence) for a recurring campaign with occurrences left.
- The author and submitter are notified.

**Run history.** The new append-only `MarketingCampaignRunEvent` records:
- STARTED, HELD, SKIPPED, DISPATCHING, CHUNK, CHUNK_REFUSED, WAITING, PAUSED, RESUMED, CANCELLED, RELEASED, RECOVERED, STALLED, and the outcome;
- counts and reason codes only, never addresses or content.

### 1.2 Chunks, the send intent, idempotency

**One chunk is one P2 WP-J send-intent call:** `createSendIntent("CAMPAIGN", { kind: "WORKFLOW", tenantId }, body)`.
- A chunk is at most **100 recipients** (`SEND_INTENT_BULK_MAX`). The brief suggested about 200; WP-J refuses more than 100 per call.
- WP-J writes, per recipient, one outbox row, one G5-sealed snapshot and one credit reservation, all or nothing per chunk.
- It renders through WP-3C's `templateHtmlForDelivery` + `prepareEmailForDelivery`, with personalisation per recipient.
- It re-checks eligibility in phase C, and calls `checkSendingAllowance` **before** `reserveCredits`, under the workspace allowance lock.

The body is built from the **frozen version**, never the editable row:
- variant A's template or subject/body, and its sender;
- the frozen audience purpose, if there is one;
- `campaign: { runId, variantKey: "A", trackingMode, utm }`.

Per chunk, before the intent, WP-3F also calls `checkSendingAllowance` itself (count 1) to read the warm-up allowance left, so the chunk is sized to fit instead of being refused whole.

**Idempotency per (run, recipient):**
1. In one transaction, the chunk is **frozen** before the intent is called:
   - a `MarketingCampaignDispatchChunk` row is written with `chunkNo` and key base `cr:<runId>:<chunkNo>`;
   - its recipients are marked `PENDING` with `dispatchChunkId` / `dispatchIndex`. They come from the `READY` + `ELIGIBLE` rows by id, `FOR UPDATE SKIP LOCKED`.
2. Each recipient's outbox key is then fixed forever: `<base>:<index>`, or the base itself for a one-recipient chunk. That is exactly what WP-J stores (`recipientKey`).
3. A chunk is retried one recipient at a time (split mode, below) with the same per-recipient keys, so a split never creates a second key.
4. **A crash after the intent committed:** the chunk stays `SENDING`. The next worker (after the lease expires) looks the keys up in the outbox. If any exist, phase C committed, because it is atomic, and the chunk is recorded from the outbox as the source of truth. The rest were refused at intent.
5. **A crash before the intent:** no key exists. The next worker sends the **same** frozen chunk with the **same** keys. WP-J answers duplicates and the unique `(tenantId, idempotencyKey)` index refuses a second row.
6. A recipient goes back to `READY` for a **new** chunk only after the intent refused the whole chunk with a `SendIntentError`, meaning nothing committed.
7. An unexpected error is checked against the outbox first. If nothing is there, the chunk is kept `SENDING` for an idempotent retry. Five in a row stop the run (`FAILING_STREAK`).
8. The run row carries a lease plus a generation fence. Recording a chunk re-checks both under the run lock, so a worker whose lease was taken over (or cleared by a pause) records nothing. The next owner, or the release job, does.

**What a refusal means for the run (`classifyIntentRefusal`):**

| Class | Codes | Effect |
|---|---|---|
| RECIPIENT | `SUPPRESSED`, `OPTED_OUT`, `CONSENT_REQUIRED`, `RECIPIENT_INVALID`, `PURPOSE_*`, `DO_NOT_EMAIL`, `NO_ELIGIBLE_RECIPIENTS` | Those recipients `EXCLUDED` with the code; the chunk is done |
| SPLIT | `RECORD_NOT_FOUND`, `TEMPLATE_VARIABLE_INVALID` (WP-J refuses the whole request for one bad record) | Retried one by one with each recipient's own key |
| RECONCILE | `IDEMPOTENCY_KEY_REUSED` | Recorded from the outbox |
| WAIT | stop, feature off, trial, inactive workspace, reputation, warm-up caps, snapshot storage, links | Recipients back to `READY`; the run waits with `waitingReason`. Mid-run gate refusals wait rather than hold, so they continue by themselves |
| STOP_CREDITS | `INSUFFICIENT_CREDITS`, `QUOTA_EXCEEDED`, `POSTPAID_CAP_REACHED`, `PRICE_NOT_CONFIGURED` | Dispatch stops; the run ends PARTIAL (FAILED if nothing was dispatched) |
| CAMPAIGN_FAULT | template, sender, domain, configuration set, request shape, `POSTAL_ADDRESS_REQUIRED`, unknown codes (fail closed) | Dispatch stops; FAILED without acceptance |

### 1.3 Caps, backpressure, headroom, fairness

Each chunk's size is the smallest of these limits (pure `sizeChunk`):

| Limit | Source | What a zero means |
|---|---|---|
| 100 | WP-J's bulk maximum | — |
| **Budget** | the version's `budgetCredits` minus the credits its messages hold or spent (reserved + held + captured, releases excluded) | **STOP**: `BUDGET_EXHAUSTED`. The run ends PARTIAL; the remaining rows stay `READY` (P3_PLAN §6.8) |
| **Recipient cap** | the version's `maxRecipients` minus the run's queued rows. A backstop: WP-3D already holds a run above its cap at expansion | **HOLD** (`AUDIENCE_CAP_EXCEEDED`) |
| **Tenant backpressure** | the workspace's queued or in-flight CAMPAIGN intents must stay below a bound (default 2,000; option 500–5,000, P3_PLAN §6.5) | **WAIT** |
| **Warm-up** | the WP-3K allowance left (workspace and the sender's domain) | **WAIT** (`DAILY_CAP_EXCEEDED`) |
| **Account headroom** | 24-hour; computed once per job pass and spent as chunks are written (`accountHeadroomNow`): the WP-3K Super Admin quota setting × (1 − 10 % auth reserve − 15 % transactional headroom), minus accepted (P1 `comm.attempt_result` when readable, else the outbox) and queued tenant messages | **WAIT** |

Two further rules:
- **Quiet hours** are applied again per chunk (WP-3E), giving WAIT `QUIET_HOURS`.
- **Fairness:** `dispatchCampaignRuns` groups ready runs by workspace, in order of their oldest progress, and gives **one chunk per workspace per turn**, rotating each workspace's runs. One workspace can never take several turns in a row while another waits.

### 1.4 Pause / cancel / resume (spec §14: pending work only)

These run as hooks in the one guarded transition function (`applyTransition`), in the person's own transaction.

**Pause:**
- Active runs (PENDING, EXPANDING, DISPATCHING) → `PAUSED`, remembering `pausedFrom`. Their lease is cleared, so an in-flight worker records nothing.
- In one statement, every `QUEUED` message of those runs is **parked** (`nextAttemptAt` +100 years), so no claim can take it.
- Up to 200 are then cancelled inline, through comm-rows `lockTenantRow` (skip locked) + `writeRow`. That is the claim-safe compare-and-swap; the same transaction releases the WP-I reservation via `settleTenantCredits`.
- A message a claim has taken is SENDING (or locked) and is **never touched**.
- Their recipients go back to `READY`. DUE runs stay DUE, and the start job skips paused campaigns.

**Cancel:**
- Every unfinished run → `CANCELLED`.
- Queued messages are cancelled the same way (`CAMPAIGN_CANCELLED`).
- READY/PENDING recipients → `CANCELLED`; open chunks are closed.
- DUE runs are cancelled by WP-3E's 0190 trigger.

**Resume (PAUSED → RUNNING):**
- Each paused run is re-checked with WP-3H `recheckRunApprovalForRun`.
- It continues from `pausedFrom`, or is `HELD` with the reason.

**Release job (`releaseCampaignMessages`)** cancels, through the same writer:
- messages parked beyond the inline bound;
- any queued message whose run is PAUSED or CANCELLED. That covers a chunk committed concurrently with a pause, or a crashed worker.

Recipients then go back to READY (paused run) or to CANCELLED (cancelled run).

### 1.5 Stalled runs

`detectStalledRuns` looks for DISPATCHING runs with no progress for 15 minutes (P3_PLAN §6.5). For each one it:
- notifies the author and submitter once per stall;
- writes a `STALLED` history row with the waiting reason;
- logs `comm_campaign_run.stalled` (ids and the reason only).

Progress clears `stalledAlertAt`. The Super Admin view of stalled runs is UI work (WP-3K/3O); the data is in the run history.

## 2. Migration 0196 (`migrations/0196_communication_campaign_execution.sql`)

It is additive and idempotent, uses one transaction (`lock_timeout` 5 s, `statement_timeout` 60 s), works as the non-superuser owner, and creates no role.

**`MarketingCampaignRun`:**
- new columns: `dispatchState` (jsonb, at most 16 KB), `lastProgressAt`, `pausedFrom` (only on PAUSED runs), `stalledAlertAt`;
- indexes for dispatch discovery and stall detection;
- the 0190 run guard is redefined whole with one added rule: **a final run state (COMPLETED, PARTIAL, FAILED, CANCELLED, SKIPPED) never changes**, so a late worker can't reopen a run.

**`MarketingCampaignDispatchChunk`** (new):
- unique `(runId, chunkNo)` and unique `(tenantId, idempotencyKey)`;
- states SENDING / DONE / ABANDONED / CANCELLED;
- counts checked;
- tenant-composite foreign keys with cascade.

**`MarketingCampaignRunEvent`** (new, **APPEND-ONLY**):
- a trigger refuses UPDATE, and refuses DELETE unless the run or campaign is gone (cascade);
- added to **all four hardening lists**: `db-migrate-local.js` `APPEND_ONLY_TABLES`, `harden-db-roles.sql`, `check-db-roles.sql` and `db-restricted-login-smoke.ts`;
- UPDATE, DELETE and TRUNCATE are revoked from every non-owner grantee in the migration too.

**`MarketingCampaignRecipient`:**
- `dispatchChunkId` / `dispatchIndex`, unique per chunk;
- a partial index on rows still to dispatch.

**`CommunicationOutbox`:** an index `(tenantId, campaignRunId, status)` on campaign rows. 0186 left this to WP-3F.

**RLS:** the 0180 `tenant_scope` policy (enabled, not forced).

**Grants:**
- `crm_app`, when it exists: SELECT/INSERT/UPDATE on chunks, SELECT/INSERT on the run history;
- nothing to `comm_service`;
- nothing to PUBLIC.

**`PlatformModule` description** of `COMMUNICATIONS_EMAIL_CAMPAIGNS` updated. The key is still off by default.

Proved natively: applied by the **non-superuser owner after hardening**; still HARDENED; a rerun skips it; the body re-runs as the owner; the owner owns both tables; the app login can't UPDATE the run history.

## 3. Files

**New:**

| File | What |
|---|---|
| `migrations/0196_communication_campaign_execution.sql` | §2 |
| `src/lib/communication-campaigns/execution.ts` | Pure: chunk sizing, caps, backpressure, account headroom, refusal classes, per-recipient keys, run outcome, fairness, stall rule |
| `src/lib/server/communication-campaign-run-control.ts` | Start checks, launch run, pause / cancel / resume hooks, claim-safe cancellation, release job, run history, worker scope |
| `src/lib/server/communication-campaign-execution.ts` | Jobs: `startDueCampaignRuns`, `dispatchRunChunk`, `dispatchCampaignRuns`, `completeRunIfSettled`, `detectStalledRuns`, `accountHeadroomNow`, `processCampaignExecution` |
| `scripts/comm-campaign-execution-e2e.ts` | The native end-to-end check (§5) |
| `tests/comm-campaign-execution.test.ts` | Pure decisions |
| `tests/comm-campaign-run-control.test.ts` | Re-check order and reasons; start / hold / skip / cancel / paused; pause, cancel, resume hooks |
| `tests/comm-campaign-intent-links.test.ts` | Tracking off, UTM present, the campaign field refused outside CAMPAIGN, deterministic chunk request |
| `tests/comm-credit-bulk-reserve.test.ts` | Bulk-reserve input checks |

**Changed:**

| File | Change |
|---|---|
| `src/lib/communication-campaigns/state-machine.ts` | RUNNING no longer refused; system action `occurrence_started` (SCHEDULED/APPROVED → RUNNING). The DB table is unchanged: those pairs were already allowed |
| `src/lib/server/communication-campaigns.ts` | Launch re-checks + launch run; pause / cancel / resume hooks in `applyTransition`; `applySystemCampaignTransition` (run outcomes); `occurrences_remain` keeps the scheduler's next occurrence; header comment |
| `src/lib/server/comm-credits.ts` | **`reserveCreditsBulk`** (WP-I, §4). Nothing else changed |
| `src/lib/server/comm-send-intent.ts` | The optional `campaign` field (§6.1) only |
| `src/lib/server/communication-campaign-schedule.ts`, `src/app/api/communications/campaigns/[id]/transitions/route.ts` | Comments only |
| `scripts/db-migrate-local.js`, `deploy/vps/sql/harden-db-roles.sql`, `deploy/vps/sql/check-db-roles.sql`, `scripts/db-restricted-login-smoke.ts` | `MarketingCampaignRunEvent` appended to the append-only lists |
| `tests/comm-campaign-state.test.ts`, `tests/comm-campaign-routes.test.ts` | Launch and resume into RUNNING allowed; system actions; launch refused when the start checks fail (422) and allowed when they pass; the run-control hooks are called |

## 4. Bulk credit reservation: measured, added, adoption proposed

`reserveCreditsBulk(tx, { tenantId, category, items: [{ intentRef, recipients }] })` follows the same contract as `reserveCredits`:
- the caller's transaction, with the ledger lock first;
- the Q10 bucket order;
- it fails closed without a price, and returns rather than throws for business refusals;
- **all or nothing**, with one reservation per intent, so capture and release per message are unchanged;
- a repeat with the same items replays; a partial overlap throws `RESERVATION_CONFLICT`;
- at most 1,000 items.

Account, price, period and buckets are read once. Each table is written with one bounded `unnest` statement, plus one guarded UPDATE per bucket touched.

**Measured on the disposable PG16, restricted runtime login, 100 credits, median of 3 rounds** (four runs of the e2e):

| | Per-recipient `reserveCredits` loop | `reserveCreditsBulk` |
|---|---|---|
| Time | **252–323 ms** | **16–20 ms** |

A whole 100-recipient chunk through the send intent (snapshots included) took **860–1,250 ms**, so the per-recipient reservation is about **25–30 %** of a chunk.

**Decision:**
1. The operation is added and natively proved: all-or-nothing `QUOTA_EXCEEDED` writes nothing; replay; conflict; one reservation, allocation and RESERVE entry per intent.
2. Swapping WP-J's per-message `reserveCredits` loop in phase C for one `reserveCreditsBulk` call was attempted and **refused by the session's permission guard**, as a change to `comm-send-intent.ts` beyond the coordinator's allowance. It is **not applied**.
3. **Proposed change for the WP-J owner** (about 8 lines in transaction C):
   - call `reserveCreditsBulk(tx, { tenantId, category, items: eligible.map(i => ({ intentRef: i.messageRef, recipients: 1 })) })` once after `checkSendingAllowance`;
   - roll back on `!ok` with the same code;
   - take each `reservationId` from the result in the insert loop.

   Semantics are identical, because phase C is already all-or-nothing.

## 5. Checks run

Node came from the given `PATH`. Logs are in the scratchpad, in files named `p3f-*.log`.

| Command | Result |
|---|---|
| `npx tsc --noEmit -p .` | exit 2. **No error in WP-3F files.** The 7 remaining errors are in the "Do not Email" agent's in-flight files (`scripts/comm-wph-preferences-native-check.ts`, `tests/comm-wph-eligibility.test.ts`) |
| `npm run typecheck:comm` | exit 0 |
| eslint on the 16 changed or new TS/JS files | exit 0 |
| `npm run lint:crm` | exit 0 |
| `npm run env:check` | exit 0 (no new setting) |
| `npm run test:comm` | 43 files passed, 6 skipped (the native suites need `COMM_TEST_PG_ADMIN_URL`; `apps/communications` is unchanged); 516 tests passed |
| WP-3F tests + `log-redaction-guard` + affected suites (22 files: campaign state/routes/version/schedule/scheduler, approvals, audiences, WP-J, reputation migration, harden script, migrate runner, schema governance, job registry, …) | **254/254 passed** |
| Full vitest | 6,703 passed, 8 failed, all in other agents' in-progress files (§5.2) |
| **`scripts/comm-campaign-execution-e2e.ts`** (disposable PG16.14 :55720, `unix_socket_directories=''`, SCRAM; Redis 127.0.0.1:6398) | **PASS, 17 checks** (`p3f-e2e-8.log`). Generated DB/role count after cleanup 0:0; cluster, Redis and storage deleted; ports closed |

### 5.1 What the e2e proves

The run used `ENFORCE_TENANT_RLS=true`, so tenant work ran on the NOBYPASSRLS runtime login. It applied the chain through 0196 as above, plus the "Do not Email" agent's 0197, because the shared eligibility loader now reads it.

**1. Scheduled one-time campaign to 1,000 synthetic leads** (snapshot audience; block template with a button link, UTM, tracking ON):
- WP-3E materialises DUE.
- The start re-checks pass and the campaign moves to RUNNING.
- WP-3D builds the snapshot and expands it (1,000 eligible).
- Dispatch moves the run to DISPATCHING and sends it in **10 chunks of 100**: 1,000 outbox rows (entry point CAMPAIGN, run + variant A on each row), 1,000 sealed snapshots, 1,000 reservations, one per recipient.
- The snapshot's button link carries `utm_source` / `utm_campaign` and no `ses:no-track`; the template footer and postal address appear once.
- The **real service** sent exactly **1,000** SendEmail calls (one per recipient) with the workspace's own `-mkt` set.
- **1,000 DELIVERY events** were projected through the real projection, giving DELIVERED.
- The run ended **COMPLETED** (1,000 accepted, 1,000 credits captured) and the campaign **COMPLETED**.
- Run history: STARTED → DISPATCHING → 10 × CHUNK → COMPLETED. People were notified.

**2. Pause mid-run** (tracking OFF), with a claim in progress on one queued message:
- The claim held the row lock during the pause and then committed SENDING. That message was **left alone, still RESERVED**.
- The other **199 unclaimed** messages were cancelled (`CAMPAIGN_PAUSED`) and their **reservations RELEASED**; their recipients went back to READY.
- A paused run dispatches nothing.
- Resume re-checked and re-dispatched the remaining 249.
- The service sent exactly 250, one per recipient.
- Tracking OFF gave `ses:no-track` on the button link, with the UTM kept.

**3. Cancel mid-run:**
- the run ended CANCELLED;
- 100 queued messages were cancelled with their reservations released;
- all 150 recipients ended CANCELLED;
- 0 sends.

**4. Budget cap of 120 credits:**
- 120 messages (100 + 20), then dispatch stopped (`BUDGET_EXHAUSTED`);
- 120 sent;
- the run ended **PARTIAL** (`BUDGET_EXHAUSTED`, 80 not dispatched, 120 captured) and the campaign **PARTIAL**.

**5. Warm-up cap of 30:**
- 30 messages, then WAITING (`DAILY_CAP_EXCEEDED`);
- 30 sent;
- the run keeps waiting.

**6. Reputation-PAUSED workspace:**
- the scheduled run was **HELD** (`REPUTATION_PAUSED`), expanded nothing and queued nothing;
- launch in that workspace was refused (422, `REPUTATION_PAUSED`) with nothing changed.

**7. Approval invalidated before start** (requested review, approved by another user, then WP-3H `closeApprovalRequests` while the campaign stayed SCHEDULED): the run was **HELD** (`APPROVAL_INCOMPLETE`). A held run is never picked again.

**8. Two workspaces interleaved fairly:**
- chunks went **E F E F**;
- the release job cancelled parked messages (credits released, recipients READY);
- both campaigns were then cancelled.

**9. Crashes:**
- **Crash after the intent committed:** the next worker recorded the chunk from the outbox by key (RECOVERED) and nothing was written twice.
- **Crash after the chunk was frozen:** the next worker sent the same keys again.
- 250 recipients gave exactly **250 messages, 250 keys and 250 sends**.

**10. Stalled-run alert:** one notification and one STALLED row per stall.

**11. Database rules** (restricted login):
- chunks and run history are isolated by workspace;
- the run history is append-only;
- a finished run can't change state.

**12. `reserveCreditsBulk`:** timed and proved (§4).

### 5.2 Full vitest

`npx vitest run`: **517 files passed, 8 skipped, 3 failed; 6,703 tests passed, 67 skipped, 8 failed.** None of the failures is in WP-3F code or in a file WP-3F changed:
- `tests/comm-wph-routes.test.ts` (2) and `tests/comm-wph-service.test.ts` (4) belong to the "Do not Email" agent's in-progress preference/consent change.
- `tests/provider-secrets-at-rest.test.ts` (2) gives `COMMUNICATION_PROVIDER_UPSERT_FAILED` in the legacy provider upsert in `communications.ts`, which belongs to WP-N and was not touched here.

## 6. Coordinator follow-ups during the work

### 6.1 Tracking and UTM through the send intent (allowed change to `comm-send-intent.ts`)

**The change:** an optional `campaign: { runId, variantKey (A–D), trackingMode?: "ON" | "OFF", utm?: { utm_source…utm_content } }` on the strict intent body.
- It is accepted for the **CAMPAIGN entry point only**; anything else gives `INVALID_REQUEST`.
- It goes into `requestHash` **only when present**, so existing hashes are unchanged.
- `trackingMode` and `utm` reach WP-3C's `prepareEmailForDelivery` (pipeline templates).
- `runId` and `variantKey` are written to the outbox row's `campaignRunId` / `campaignVariantKey` **inside transaction C**, so a message and its run link are atomic.
- The renderer is exported for tests as `renderSendIntentContent`, together with the `SendIntentTemplateSource` / `CampaignLinkSettings` types.

**Tests:**
- unit: tracking OFF gives `ses:no-track`; UTM present is appended to web links only (not the unsubscribe or preference links); the default is trackable with no UTM; the field is refused outside CAMPAIGN;
- native: both cases checked in the snapshots of real chunks (§5.1 items 1 and 2).

**Postal address:** the e2e supplies one through `SendIntentDeps.postalAddress`, as WP-J's e2e does, via `ExecutionOptions.intentDeps`.

**In production:** the job entry below passes no `intentDeps`, so block, rich-text and custom-HTML campaigns fail `POSTAL_ADDRESS_REQUIRED` (a campaign fault, so the run is FAILED) until the coordinator's postal-address setting feeds WP-J's default `postalAddress`. Plain-text campaigns are unaffected.

### 6.2 "Do not Email" (owner decision 14 Dec)

- No purpose consent is required at start. A missing frozen purpose no longer holds the run, and the chunk request omits `purposeKey` when there is none.
  - **Dependency:** WP-J's schema still requires `purposeKey`, so until the "Do not Email" change makes it optional, such a chunk is refused `INVALID_REQUEST` (a campaign fault).
  - WP-3D always freezes a purpose today, so this doesn't arise in practice.
- Per-recipient eligibility is the shared WP-H loader inside the send intent, at intent and at claim. WP-3D's expansion already uses the same loader. There is no WP-3F copy.
- `DO_NOT_EMAIL` is a RECIPIENT refusal and is counted as `counts.skippedDoNotEmail`. The count covers recipient rows with that exclusion reason, whether refused at expansion or at intent, plus WP-3D record exclusions once the shared loader reports that reason.

## 7. Job entries (not registered, by instruction)

Add the job to `src/lib/server/job-registry.ts`:

```ts
  // Communications P3 WP-3F: start due campaign runs, dispatch them in chunks through the guarded send intent, complete them.
  "communications.executeCampaignRuns": {
    name: "communications.executeCampaignRuns", queueClass: "operational", isRecurring: true,
    repeatMs: 30_000, isTenantScoped: false,
    description: "Starts due email-campaign runs after re-checking approval, gates, reputation and price; dispatches expanded runs in chunks of at most 100 through the P2 send intent (budget, recipient cap, per-tenant backpressure, warm-up and account headroom; round-robin across tenants); releases queued messages of paused/cancelled runs; completes runs (COMPLETED/PARTIAL/FAILED) and alerts on stalled runs (Communications P3 WP-3F).",
  },
```

Add it to `scripts/worker.ts`: the import, and the `RECURRING_PROCESSORS` entry (add both together):

```ts
import { processCampaignExecution } from "@/lib/server/communication-campaign-execution";
// ...
  "communications.executeCampaignRuns": () => processCampaignExecution({ timeBudgetMs: 25_000, chunkSize: 100, maxChunks: 300 }),
```

**Notes:**
- WP-3D's `communications.expandCampaignAudiences` and `buildAudienceSnapshots` (already registered) do the expansion. WP-3E's `materializeCampaignOccurrences` (already registered) creates the DUE runs.
- The job is safe on several workers at once: run leases with a generation fence, `SKIP LOCKED` everywhere, and unique chunk and outbox keys.
- Once the postal-address setting exists, WP-J's default deps should read it. No `intentDeps` is needed here.

## 8. What other packages need

### WP-3I (A/B tests and resends)

- **Variants:**
  - `chunkIntentRequest` always sends variant A today, and the recipient row gets `variantKey = 'A'`.
  - For A/B, assign `variantKey` and `bucket` on the recipient rows **after eligibility** (the WP-3D expansion leaves them NULL), then build one intent per (chunk, variant) from that variant's template, subject and sender. Splitting a chunk by variant keeps one key per recipient if each variant sub-chunk gets its own `chunkNo`.
  - `campaign.variantKey` already flows to the outbox row.
- **Test-then-remainder:**
  - a REMAINDER run (0186 kind, needs `parentRunId`) goes through this same engine;
  - create it DUE with `releaseAt` at the window's end (the run guard only checks approval for ONE_TIME/RECURRING kinds);
  - the start job's re-checks apply.
- **Resends (Q11 unlimited):**
  - a RESEND run is a new run with its own recipients (parent's accepted, delivered, not opened/clicked, still eligible). Create its recipient rows `READY`/`ELIGIBLE` and the run `PENDING` with `cursor.phase = 'EXPANDED'`, or reuse WP-3D's expansion with a "parent outcome" source;
  - per-recipient idempotency holds because keys are per run;
  - **frequency limits:** none by default (Q14). If a tenant sets one, it belongs in the shared WP-H eligibility loader, so WP-3F, WP-J and the claim all see it;
  - **budget:** my budget is per **version** (all runs of the approved version). Decide whether resends count against the parent version's `budgetCredits` (they do today, if they use the same version) or need their own.
- `RESTRICTED` disables resends and test-then-remainder (§6.11). Check `checkSendingAllowance` / gate state before creating such runs.

### WP-3L (analytics)

- **Per message:** `CommunicationOutbox.campaignRunId` + `campaignVariantKey` are set atomically at intent, with the new index `(tenantId, campaignRunId, status)`. Outcome and delivery columns come from the projection.
- **Per recipient:** `MarketingCampaignRecipient` (status QUEUED/EXCLUDED/CANCELLED/READY; `outboxId`, `reservationId`, `exclusionReason`, `dispatchChunkId`). The recipient status is **not** updated after QUEUED: join the outbox for SENT, DELIVERED, bounced and so on.
- **Per run:** `counts` and `reasons` (§1.1) are written once at completion. `MarketingCampaignRunEvent` holds the timeline (per-chunk counts, refusal codes, waits, holds, pauses).
- **Credits:** `CommunicationCreditReservation` by `intentRef` = outbox id (captured, released, held), summed per run at completion.
- **Denominators:** eligible (WP-3D counts) ≠ dispatched (outbox rows) ≠ accepted. Show them separately (spec §16). Messages cancelled by a pause are in the outbox as `CANCELLED` with `CAMPAIGN_PAUSED`: exclude them from delivery denominators.
- **Campaign-level rollups:** sum over the campaign's runs. A campaign can have several runs: recurring, resends, remainder.

### Others

- **WP-J owner:**
  - the bulk-reserve swap (§4);
  - a campaign sender principal: the send intent resolves the sender for a WORKFLOW system actor, so the campaign's sender must grant **`AUTOMATION:WORKFLOW`** (the e2e fixture does). A `CAMPAIGN` automation principal, checked against the submitter's permission at submit, would be cleaner;
  - make `purposeKey` optional (§6.2).
- **P1 / `apps/communications` (off-limits here):**
  - per-tenant weights and a per-tenant campaign token bucket in claim discovery and the limiter (P3_PLAN §6.5). The CRM side is fair per chunk, and claim discovery is already round-robin per tenant;
  - the 60 % campaign share of the shared bucket;
  - the CRM can't see the comm Redis limiter. It uses the WP-3K quota setting and P1 attempt results for account headroom.
- **WP-3O (UI):**
  - run views from `MarketingCampaignRun` (status, `dispatchState.waitingReason`, `counts`) and `MarketingCampaignRunEvent`;
  - a Super Admin stalled-runs list;
  - show 422 `VALIDATION_FAILED` reasons on launch;
  - an "execution owner" reassignment for runs held `OWNER_*`.
- **WP-3G (dry run):** reuse `sizeChunk` / `runStartChecks` for pre-send checks; the cost estimate is 1 credit per eligible recipient.
- **WP-3H:** none needed. `recheckRunApprovalForRun` is used at start and at resume.

## 9. Limits and open points

- **Held runs on a RUNNING campaign** (execution owner lost mid-run, or the recipient-cap backstop): the campaign stays RUNNING until someone pauses or cancels it. Owner reassignment is not built. Scheduled runs held at start leave the campaign SCHEDULED; it can be reopened or cancelled.
- **Mid-run gate or reputation refusals wait, they don't hold**, so sending continues by itself after a restore. The stalled-run alert surfaces long waits.
- **Budget is per approved version** (all its runs). For one-time campaigns that is the campaign. For recurring campaigns this is a choice to confirm.
- **Recurring campaigns:**
  - `occurrences_remain` returns the campaign to SCHEDULED, keeping the scheduler's next occurrence;
  - while a run is in progress, the scheduler doesn't materialise the next occurrence. A run longer than the interval makes it late, and the Q8 rule then applies;
  - WP-3A's submit still refuses recurrence (`RECURRENCE_NOT_AVAILABLE`), so this path is unit-tested only.
- **Chunk size 100** (WP-J's limit), not 200.
- **Plain-text campaigns** with legacy `{{tokens}}` are refused `TEMPLATE_VARIABLE_INVALID` by WP-J's ad-hoc renderer unless the variables are declared. Use templates.
- **Not run:**
  - the e2e in `ENFORCE_TENANT_RLS=false` mode;
  - `test:comm`'s native suites, which are unchanged by this WP;
  - a browser;
  - real SES;
  - any load beyond 1,000 + about 1,000 recipients on one machine.
- **Records:** this folder's HANDOFF and LEDGER, and the P0 PROGRESS and TRACEABILITY files, were not updated, by instruction. Suggested notes:
  - D08: campaign execution, partial (variants and resends are WP-3I);
  - D06: per-chunk credit reservation, budget cap, reservations released on pause/cancel, locally tested;
  - T14: runs, pause/cancel/resume, completion states, locally tested;
  - T01: chunks and run history isolated, locally tested.
