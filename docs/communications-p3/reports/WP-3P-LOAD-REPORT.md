# P3 WP-3P (load tests and P3 release evidence): load report

**Date:** 14 December 2026.

**Scope:** P3_PLAN §5 WP-3P and §4 exit items 1 (campaign load and fairness), 4 (provider policies) and 5 (billing), run locally against the SES stand-in. The six scenarios in the WP-3P brief: large campaign, multi-tenant fairness, auth email under campaign load, provider policies, billing, and crash/restart.

**State:**
- The load script is **implemented and was run once at full scale (PASS, 10 checks, 3,345 s)**. Seven smaller dry runs at 5 % scale were used to debug it.
- **This laptop, not production.** Apple silicon, 8 cores, 16 GB, macOS. PostgreSQL 16.14 (Homebrew, default `shared_buffers` 128 MB, `work_mem` 4 MB, `max_connections` 150, fsync on), Redis on 127.0.0.1:6402 and Node 23.10. Every process ran on the same machine, with no network latency to the database, Redis or "SES".
- **Nothing reached SES.** All 49,542 SendEmail calls went to a loopback stand-in through the real AWS SDK clients (`COMM_SES_ENDPOINT`). There was no AWS, VPS or Docker, no git write and no `npm install`. `apps/unnatividya`, the WP-3O pages, `job-registry.ts`, `scripts/worker.ts`, the LEDGER and the HANDOFF files were not touched.
- **Not** reviewed, committed, deployed or production-tested. P3 exit item 1 still needs the production dark-deploy run to the SES simulator (owner approval) and a CRM web-latency measurement. Neither was run here (§9).
- The cluster, Redis, generated roles and databases, and temporary trees were removed afterwards. The script reports a generated DB/role count of 0:0 after every run.

## 1. Results at a glance

| Item | Target | Measured (full run) | Verdict |
|---|---|---|---|
| Auth email, intent → SES-accepted, no campaign load | p95 ≤ 5 s | p50 151 ms, **p95 269 ms**, p99 274 ms (45 intents) | **Met** |
| Auth email during the 20k campaign (raised rate, crash mid-run) | p95 ≤ 10 s | p50 150, **p95 263**, p99 276 ms, max 4.26 s (1,628 intents) | **Met** |
| Auth email at the real 14/s with 5 campaigns saturating the shared rate | p95 ≤ 10 s | p50 135, **p95 250**, p99 258 ms (275 intents) | **Met** |
| Auth email during provider policies (throttle, 5xx, daily cap, account pause) | p95 ≤ 10 s | p50 140, **p95 278 ms**, but **p99 300.4 s**: the 20 intents held by the account pause waited ~300 s after recovery | **p95 met, p99 missed** while recovering from a pause (§4.4, F7) |
| Duplicate sends after a worker and sender SIGKILL, throttling, 5xx, pause and restarts | 0 | 0 messages reached the stand-in twice (49,542 calls checked per intent) | **Met** |
| Per-tenant queued bound (set to its minimum, 500) | ≤ 500 | max 500 for each of the 5 workspaces; 143 `TENANT_BACKPRESSURE` waits | **Met** |
| Round-robin fairness, 5 workspaces of 2k–10k at once | proportional | 492/491/540/572/546 accepted in 240 s; Jain index **0.9964**; max/min 1.165 | **Met** |
| Account rate 14/s (auth reserve 3/s) | never above | stand-in saw max 12/s, **0** over-rate throttles in the whole run | **Met** |
| Daily-quota cap | campaigns stop, auth continues | campaigns stopped 136 sends after the cap was set, then 0 sends in the last 30 s of a 60 s window. Auth sent 61. 0 failed. Resumed after the quota was raised | **Met** |
| Captured credits = accepted recipients | exact | exact in all 8 workspaces (47,000 tenant messages) | **Met** |
| Daily credit reconciliation | clean | **10 false-positive mismatches** (`CAPTURE_WITHOUT_ACCEPTANCE` for UNKNOWN_ACCEPTANCE messages that a DELIVERY event resolved) | **Missed** (F3) |
| Large campaign of 20,000 leads | completes | COMPLETED; 20,000 accepted, captured, delivered and in rollups; 1,612 s first to last send | Completed, but dispatch is capped near 12–13.5/s per run (F4) |
| CRM p95 web latency under campaign load (T28) | ≤ 10 % regression | **not measured** (no web traffic in the harness; no P0 baseline) | **Not run** |

## 2. What was built

- **`scripts/comm-load-e2e.ts`** (new). One file with three roles, each a separate OS process, so a crash is a real `SIGKILL`:
  - **Orchestrator.** It creates the disposable database and its logins and runs migrations (chain bootstrapped by a superuser app login, hardened with `deploy/vps/sql/harden-db-roles.sql`, then 0204 and 0205 applied by `db-migrate-local.js --upgrade` as the non-superuser owner, checked HARDENED, rerun skipped). It seeds data and runs the loopback SES stand-in.
  - The orchestrator also acts as "web". It uses the Super Admin settings, the real campaign service as the campaign manager on the restricted login (create, submit, schedule/launch), and the real platform password-reset producer (`requestPasswordResetByEmail`, `PLATFORM_AUTH_EMAIL_ROUTE=intent`, systemEmailRoute SES).
  - It samples every 2 s: `pg_stat_activity`, `pg_locks`, `pg_stat_statements` per phase, `pg_stat_user_tables`, SQL and BullMQ queue depths, and child stats.
  - **`--role=sender`.** The real communications service, sender role (`startService`): claim loops, BullMQ workers, the P1 limiter on Redis, and the platform and tenant SES adapters, all with production defaults (concurrency auth 4 / campaign 2, comm DB pool 3). The CRM's signed internal API (claim, eligibility, payload, outcome, release) is served in the same process, as the web container would serve it. It emits RSS, heap, CPU %, event-loop delay p99, per-operation timings, log-event counts and limiter status.
  - **`--role=worker`.** The CRM worker's campaign jobs with the options registered in `scripts/worker.ts`: materialize occurrences, audience snapshots, expansion (chunk 500), `processCampaignExecution` (`timeBudgetMs 25 000, chunkSize 100, maxChunks 300`) and attempt reconciliation every 20 s.
  - **Deviation:** the worker's cadence was 2 s. Production uses 30 s for `executeCampaignRuns` and 60 s for expansion.
  - **SES stand-in:** STS GetCallerIdentity, SESv2 GetAccount and SendEmail. It enforces the account's per-second rate as a token bucket (one second of burst) and records every call (intent, attempt, configuration set, outcome). Policies can be switched on by call index:
    - throttle every n-th call (429 `TooManyRequestsException`);
    - a 5xx burst (500 `InternalFailure`), part of it "secretly accepted";
    - account pause (400 `SendingPausedException`, with `SendingEnabled=false` in GetAccount);
    - `Max24HourSend` / `MaxSendRate` reported by GetAccount.
  - Guards and options:
    - Database URLs are asserted to be loopback, ports 55820–55829 and a generated `p3p_` database. Redis must be 127.0.0.1:6402. The script refuses `NODE_ENV=production`.
    - Logs go only to `p3p-*` files in the scratchpad.
    - Options: `P3P_SCALE`, `P3P_FAIR_WINDOW_MS`, `P3P_MIGRATE_ONLY=1`, `P3P_GW1_STRICT=1`.
- **`migrations/0204_comm_attempt_result_finished_idx.sql`** (new, the only fix applied; see §7).

How it was run: `ENFORCE_TENANT_RLS=true` for the whole run. Tenant work used the NOBYPASSRLS runtime login, and the CRM owner pool used the hardened app login (BYPASSRLS, like `crm_app`). Command (all variables inline):

```
LOCAL_POSTGRES_ADMIN_URL=postgresql://postgres:…@127.0.0.1:55820/postgres PSQL_PATH=/opt/homebrew/opt/postgresql@16/bin/psql \
COMM_TEST_REDIS_URL=redis://127.0.0.1:6402/0 P3P_SCRATCH=<scratchpad>/p3p-run P3P_SCALE=1 npx tsx scripts/comm-load-e2e.ts
```

**Deviations, stated plainly:**
1. **A snapshot of the tree was used.** Other agents edited the sources during the work. A dry run broke when a restarted worker loaded a new `comm-send-intent.ts` that needed the then-unapplied `notBefore` column of 0205. The full run therefore ran from a copy of `src`, `apps/communications`, `packages`, `tests`, `scripts`, `migrations`, `db-bootstrap` and `deploy`, taken on 14 Dec at about 21:37 IST (`tsc` clean). The evidence is for that snapshot. 0204 was added after the full run and checked with `P3P_MIGRATE_ONLY=1` against the live tree (applied as the owner, HARDENED kept, rerun skipped, 0205 applied after it).
2. **The runtime login got the comm reader grant.** This is the same as the WP-J and WP-3F e2e checks, and against runbook G-W1. Without the grant, tenant claims fail (F1).
3. **The account daily quota setting was 200,000.** The default is 50,000. With 50,000, the warm-up 30 % account share caps any workspace at 15,000 a day, so the 20k campaign could not finish in a day (F9).
4. **Phases 1 and 2 drained at a raised stand-in rate** (GetAccount `MaxSendRate` 200, bucket 1,000/s) to measure pipeline capacity. The fairness window and phases 0 and 3 used the **real 14/s**. At 14/s, sending 20,000 alone takes at least 30.3 min at the 11/s shared rate.
5. **Quiet hours were off** on the test campaigns, as in the WP-3F e2e.
6. **Simulator recipients only** (`success+…@simulator.amazonses.com`). Projected events are marked simulator, so they never suppress.

## 3. Scenario results (full run, scale 1)

### 3.1 Large campaign: 20,000 synthetic leads, one workspace (phase 1)

Scheduled campaign, snapshot audience, block template with a tracked button and UTM. Stand-in rate raised.

| Measure | Value |
|---|---|
| Due → run created → expanded | 9.2 s → 13.2 s (snapshot and expansion of 20,000 in about 4 s, chunks of 500) |
| Dispatch chunks | 200 chunks of 100. Chunk wall time (frozen → linked, includes the WP-J send intent with sealed snapshots and bulk reservation) p50 **1,431 ms**, p95 1,514 ms. One chunk took 121.9 s: it was open at the SIGKILL and was recovered after its 120 s run lease |
| DB statement time | 439.5 s in total for the phase, about **22 ms of DB time per message** over its whole life (intent, claim, eligibility, payload, outcome, capture), or 2.2 s per 100-recipient chunk |
| Sends | 20,000 stand-in calls for 20,000 intents and 20,000 recipients; 0 called twice |
| Throughput | 13.5/s before the kill; 12.4/s first to last (1,612 s); 95 % after 1,598 s. Bursts reached 108 sends/s, then stopped. Dispatch is the limit, not sending (F4) |
| Run | COMPLETED: dispatched 20,000, accepted 20,000, creditsCaptured 20,000, failed 0, unknownAcceptance 0 |
| Events | 20,000 DELIVERY events: inbox insert 1.8 s; projection 87.7 s (**228 events/s**, calls of 100); 20,000 DELIVERED |
| Rollups | `processCommunicationAnalytics` 4.7 s; hourly rollup = 20,000 messages / accepted / delivered / creditsCaptured (matches the outbox) |
| Queue depth | BullMQ campaign waiting ≤ 47 (maxBacklog 50); auth waiting 0; SQL `QUEUED` per workspace ≤ the 2,000 default bound |
| Postgres connections | max **24**, p50 9 (all processes: two CRM pools of 10 per process, comm pool 3, sampler) |
| Lock waits | waits in 9 of 814 samples, at most 2 at once, all on `pg_advisory_xact_lock` (the credit ledger lock). `pg_locks` ungranted ≤ 2 |
| Worker process | RSS ≤ 205 MB, heap ≤ 89 MB, CPU p50 0.5 % / max 30 %, event-loop p99 ≤ 31 ms |
| Sender process | RSS ≤ 167 MB, heap ≤ 64 MB, CPU p50 2.3 % / max 63 %, event-loop p99 ≤ 36 ms |
| Internal API (in the sender) | claim:campaign p50 3.3 ms (p95 max 310 ms); eligibility 2.2 ms; payload 2.5 ms (max p95 82); outcome 2.2 ms (max p95 52) |

Heaviest statements in phase 1 (`pg_stat_statements`):

| Total ms | Calls | Mean ms | Statement |
|---|---|---|---|
| 228,827 (**52 %**) | 80,136 | 2.86 | `select … from "Lead" where "tenantId" = $1 and lower(btrim(email)) = any($2)` (`contact-flags.ts leadsWithAddress`), F2 |
| 89,628 (20 %) | 143,376 | 0.63 | `assertRestrictedRuntimeRole` catalogue check on every scoped transaction, F6 |
| 25,771 | 20,400 | 1.26 | `pg_advisory_xact_lock` (credit ledger) |
| 8,817 | 654 | 13.5 | `getAccountSendingStatus` 24-hour count over `comm.attempt_result` ⋈ `comm.attempt` (each dispatch pass), F10 |
| ≈ 6,000 each | 20,000 | 0.3 | outbox state updates (claim, payload hand-out, outcome) |

### 3.2 Multi-tenant fairness (phase 2)

Five workspaces of 2,000 / 3,000 / 4,000 / 6,000 / 10,000 launched together. The worker ran with `tenantQueuedCap` 500 (the minimum, to make the bound visible). The stand-in ran at the real 14/s and auth was injected every second.

- 240 s window, which started once every workspace was sending. Accepted per workspace: **492 / 491 / 540 / 572 / 546**. Jain fairness index **0.9964**, max/min 1.165. No workspace ran out inside the window.
- Rates: campaign 11.0/s and auth 1.0/s, which is exactly the shared 11/s and the auth reserve of 3/s, with auth using only what it needed. The stand-in saw at most 12 sends/s and 0 over-rate throttles.
- Per-workspace queued campaign intents (QUEUED + SENDING): max **500** for each workspace, never above. The run history shows 143 `TENANT_BACKPRESSURE` waits.
- Sizes are not weighted: the round-robin gives equal turns. P3_PLAN §6.5's per-tenant weights and campaign token bucket are not built (WP-3F §8).
- Resources: connections max 24 (p50 19); 0 lock waits. Sender CPU p50 9 %, RSS ≤ 157 MB. Worker RSS ≤ 204 MB.
- Drain at the raised rate: 787 s for the remaining ~21,000 (about 27/s, five runs each on their own lease). All five runs COMPLETED with 2,000 / 3,000 / 4,000 / 6,000 / 10,000 accepted and 0 sent twice.
- Chunk p50 125 ms, p95 1,141 ms. Smaller workspaces have faster chunks; see F2.

### 3.3 Auth email under campaign load (all phases)

One platform password-reset intent per second through the real producer, each for a distinct user. Latency runs from intent `createdAt` (database) to the stand-in's 200 response (SES-accepted). Request → accepted is within 2 ms of these figures.

| Phase | Load | Intents | p50 | p95 | p99 | max |
|---|---|---|---|---|---|---|
| 0 | none (14/s) | 45 | 151 ms | 269 ms | 274 ms | 274 ms |
| 1 | 20k campaign, raised rate, SIGKILL + restart | 1,628 | 150 ms | 263 ms | 276 ms | 4.26 s |
| 2 | 5 campaigns saturating the shared 11/s (14/s) | 275 | 135 ms | 250 ms | 258 ms | 260 ms |
| 3 | throttle, 5xx, daily cap, account pause (14/s) | 492 | 140 ms | 278 ms | **300.4 s** | 300.5 s |

- The P1 targets (5 s normal, 10 s busy) are met at p95 in every phase.
- The 4.26 s maximum in phase 1 is the restart window after the SIGKILL.
- In phase 1, 1 intent had not been accepted when the phase was measured. 1,627 of 1,628 were SENT.
- **Missed:** in phase 3 the 20 intents held during the account pause were sent 280–299 s after recovery. That gives p99 300 s (F7).

### 3.4 Provider policies (phase 3, real 14/s)

Workspace P had 1,500 leads. Policies were driven by P's call index at the stand-in. Workspace W (warm-up) ran alongside.

- **Throttling.** Every third P call from #100 to #400 got 429. Result: 100 throttled intents; all **100 retried and accepted**; 0 `ATTEMPTS_EXHAUSTED`.
  - Each throttle costs one of the five attempts (`COMM_MAX_ATTEMPTS`). A long throttling period could fail messages (F11).
  - There were no over-rate throttles from the limiter itself during the whole run.
- **5xx.** Calls #450–#469 got 500 `InternalFailure`; the stand-in counted the first 10 as accepted.
  - Result: 20 intents went to `UNKNOWN_ACCEPTANCE` (`SES_SERVICE_ERROR`) with credits HELD. **None was retried** (one stand-in call each).
  - In phase 4, DELIVERY events resolved the 10 secretly accepted ones to SENT, captured.
  - The 10 dropped ones stay UNKNOWN_ACCEPTANCE / HELD. There is no tenant manual-decision action (G-W17).
- **Daily-quota cap.** GetAccount `Max24HourSend` was set to 53,674, so the non-auth cap was 48,306, 150 above the 48,156 calls made so far. The sender was restarted so it read the new quota at once.
  - Within 60 s, campaign calls stopped after **136** more. There were **0 campaign calls in the last 30 s**.
  - The limiter reported `sharedBlocked: QUOTA_EXHAUSTED`, and 99 claims were released `RATE_BLOCKED:QUOTA_EXHAUSTED`. Messages waited in SQL; none failed or expired.
  - **Auth kept sending (61 accepted)** from its 10 % daily reserve.
  - After the quota was raised and the sender restarted, sending resumed.
- **Account pause.** For 20 s the stand-in answered `SendingPausedException` with `SendingEnabled=false`.
  - Only 2 calls reached it (1 tenant, 1 platform). Each adapter then latched paused locally (`SES_SENDER_PAUSED`, 300 s hold), and the sender stopped asking for tenant claims.
  - Held: 50 tenant messages (49 `SES_SENDER_PAUSED`, 1 `SES_SENDING_PAUSED`) and **20 auth intents**. **0 failed or expired; none lost.**
  - **Recovery needed a sender restart.** The latch clears only on `resume()` or a restart, and nothing calls `resume()` automatically.
  - After the restart, held rows waited out their 300 s hold. All **70/70 were sent once**, 280–299 s after the resume.
- **Warm-up.** Workspace W (800 leads, no override, stage 0) had exactly **500** outbox rows and 500 accepted. The run stayed DISPATCHING, waiting `DAILY_CAP_EXCEEDED`.

### 3.5 Billing (phase 4)

| Workspace | Stand-in accepted | Credits captured | Held |
|---|---|---|---|
| L | 20,000 | 20,000 | 0 |
| F1–F5 | 2,000 / 3,000 / 4,000 / 6,000 / 10,000 | same | 0 |
| P | 1,490 (incl. 10 accepted behind a 5xx) | 1,490 | 10 (dropped 5xx, UNKNOWN) |
| W | 500 | 500 | 0 |

- **Captured = accepted recipients exactly.** In every workspace, the set of captured reservations equals the set of intents the stand-in accepted: 0 accepted without capture, 0 captured without acceptance. Bucket `capturedCredits` matches the reservations.
- **Bounces after acceptance stay billable.** 50 permanent bounces gave `SENT:BOUNCED`, with credits still CAPTURED.
- **Holds:**
  - the 10 UNKNOWN that DELIVERY events resolved became SENT / CAPTURED (`resolveHold accepted`);
  - the 10 without evidence stay HELD, and reconciliation reports them as `AGED_HOLD` once older than the stale window.
- **Platform auth mail:** 0 credit reservations. It is metered, not billed.
- **Daily reconciliation** (`runCreditReconciliation`, attempt checks RAN, 47,000 reservations, 47,150 attempts): **10 mismatches, all `CAPTURE_WITHOUT_ACCEPTANCE` for the 10 event-resolved UNKNOWN messages** (F3). Nothing else was flagged. With `staleAfterSeconds=0` it also reports the 10 `AGED_HOLD` (expected).
- **Warm-up cap respected** (§3.4).

### 3.6 Crash and restart (phase 1, plus the restarts in phases 2 and 3)

- **SIGKILL at 8,022 accepted.** The worker and the sender were killed at the same moment and restarted 3 s later.
  - At the kill: 38 messages SENDING, 40 QUEUED, 1 dispatch chunk open, 8,100 outbox rows.
  - After recovery: **20,000 accepted, 20,000 distinct intents and recipients, 0 sent twice**, 0 UNKNOWN_ACCEPTANCE. The run COMPLETED 1,016 s after the restart.
  - The open chunk was finished by the next worker from the outbox, by key, with nothing written twice.
  - The 38 in-flight messages were reclaimed after the **300 s claim lease** (`COMM_LEASE_SECONDS`) and sent once. BullMQ failed the killed sender's 2 active jobs (`maxStalledCount 0`), as designed.
- **Dry run, 5 % scale.** One message killed between its attempt row and the SES call ended `UNKNOWN_ACCEPTANCE` with no stand-in call. It was never sent, and it is held with no tenant action available (G-W17). This is the designed trade-off (never a duplicate), but such a message is lost unless someone acts.
- **Other restarts.** The sender was restarted 7 more times (rate changes, quota changes, pause recovery) and the worker 2 more times, always with SIGTERM. No duplicates, no lost messages, limiter usage kept in Redis.

## 4. Bottlenecks found

**B1 (F4): dispatch duty cycle.** `dispatchRunChunk` extends the run lease to `now + 120 s` after every chunk. The pass ends after its 25 s budget still holding the lease, and the discovery query skips runs with a live lease even for the same owner. So a run dispatches for ~25 s (about 18 chunks of 100 for a 20k workspace) and then waits up to 120 s. The chunk timeline showed bursts at 21:46:00–21:46:25, nothing until 21:48:20, then the next burst.
- Measured result: about 12–13.5 recipients/s per run, with send bursts of 108/s.
- At today's 14/s account this is just enough (shared rate 11/s). After a quota increase (P3-AWS3) it is the ceiling for one large campaign.
- With production's 30 s cadence the cycle is the same, about 150 s.
- A stalled-run alert is not triggered (that needs 15 min).

**B2 (F2): the address lookup under RLS.** `leadsWithAddress` runs several times per recipient (intent eligibility, claim eligibility, flag checks). Under the restricted login its expression index cannot be used, because `lower()` and `btrim()` are not LEAKPROOF and so cannot be pushed below the RLS policy. PostgreSQL scans the workspace's leads instead.
- Measured: 2.86 ms per call at 20,000 leads, about half of all DB time. Chunk time follows workspace size: 1.43 s per 100 for the 20k workspace, 0.12 s for the smaller ones.
- Synthetic check (same index and policy): **0.035 ms without RLS against 31 ms with RLS** at 200,000 leads. A workspace of 200k leads would need about 10 s per chunk.
- Today production runs the app login with BYPASSRLS (until phase F), so this appears when `ENFORCE_TENANT_RLS=true` is switched on.

**B3 (F6): the runtime-role safety check.** `assertRestrictedRuntimeRole` runs on every scoped transaction (about 7 per message). It costs 0.63 ms each, which is 20 % (phase 1) and 25 % (phase 2) of DB statement time.

**B4 (F5): event projection rate.** The worker registers `communications.projectProviderEvents` at `limit 100` every 5 s, a ceiling of **20 events/s**. One process looping measured 228 events/s. At the full 14/s, SES produces at least two events per message (send and delivery), so the projection backlog would grow during sustained campaigns and fall further behind after a quota increase.

**B5 (F10): account headroom read.** `getAccountSendingStatus` joins all of `comm.attempt_result` and `comm.attempt` for the last 24 h, on every dispatch pass. It cost 13.5 ms mean at about 22k attempts and 33.4 ms at about 47k. Neither table has a time index, and neither is ever purged. Migration 0204 adds the `finishedAt` index (§7). The join to `comm.attempt` still scans that table.

**B6:** the credit-ledger advisory lock, 1.26 ms mean, accounts for the only lock waits seen (at most 2 at once). It is not a problem at this concurrency, but it serialises captures and reservations per workspace if the campaign worker concurrency is raised.

Not bottlenecks here:
- **Connections:** max 24 of 150.
- **Memory:** sender ≤ 241 MB RSS (heap 124 MB) in the drain, worker ≤ 205 MB, orchestrator ≤ 243 MB, all flat across 20k–25k messages.
- **CPU:** sender p50 2–9 %, max 69 %.
- **Event-loop delay:** p99 ≤ 36 ms.
- **The comm pool of 3:** outcome p95 ≤ 52 ms.
- **Expansion:** 20k in about 4 s.
- **Rollups:** 20k in 4.7 s.

## 5. Findings

| # | Finding | Severity | Fixed? |
|---|---|---|---|
| F1 | **Conflict with G-W1.** With `ENFORCE_TENANT_RLS=true`, the tenant claim and outcome paths read `comm.attempt` on the **tenant runtime login**: `comm-claims.ts` `claimTenant` → `attemptEvidenceForRow` inside `withTenantWorkerTransaction` → `withTransaction`, which uses the runtime pool when enforcement is on. Without the comm reader grant (as G-W1 requires), **every tenant claim fails** with 42501 "permission denied for schema comm" (seen in a dry run as `CRM_UNREACHABLE` on every claim; nothing was sent). With the grant, the G-W1 cross-tenant read of `comm.attempt` comes back. **Blocks phase F** (RLS enforcement); not today (enforcement is off and the app login has the grant) | High at phase F | No: claim-path design. Options: read attempt evidence on the CRM owner pool (as for platform rows), a tenant-scoped SECURITY DEFINER read, or tenant policies on `comm.attempt` |
| F2 | RLS disables the `Lead_dup_email_idx` expression index (non-LEAKPROOF `lower`/`btrim`): workspace-size scans on every address lookup (B2). The same pattern affects other `lower(btrim(…))` lookups under the restricted login (duplicate rules, contact flags) | High at phase F for large workspaces | No: needs a stored normalised-email column with a plain index (table rewrite) or an owner-pool lookup scoped by tenant |
| F3 | **Reconciliation false positive:** a message that ended UNKNOWN_ACCEPTANCE and was later resolved by a DELIVERY event (SENT, captured) has no ACCEPTED attempt result. `findCreditMismatches` therefore flags it `CAPTURE_WITHOUT_ACCEPTANCE` every day | Medium (noise that hides real mismatches) | No: billing reconciliation logic (WP-I). Treat outbox acceptance from projected events (`acceptedAt` + provider id) as acceptance evidence |
| F4 | Dispatch lease duty cycle (B1): about 12–13.5/s per run | Medium after a quota increase; fine at 14/s today | No: lease semantics are crash-safety critical. Proposed fix: release the run lease when the pass ends, or let discovery include runs leased by the same owner (`prepareChunk` already allows the same owner) |
| F5 | Projection ceiling of 20 events/s (B4) | Medium | No (`scripts/worker.ts` is off-limits). Raise `limit` to 500 (the allowed maximum) and/or loop within a time budget |
| F6 | Runtime-role check on every transaction: 20–25 % of DB time (B3) | Medium | No (security control). Cache the result per pooled connection (backend pid + role), recheck on reconnect |
| F7 | **Account pause recovery:** each adapter latches paused until a restart (no automatic `resume()`). After a resume, held messages wait out `SES_CONFIGURATION_HOLD_SECONDS` = 300 s, so auth email arrives about 5 min after the pause clears (p99 300 s, target 10 s missed in that window). Nothing is lost or resent | Medium | No: re-queue held rows (`nextAttemptAt = now()`) on resume/start, and add a resume path that follows GetAccount `SendingEnabled` |
| F8 | Crash recovery waits out the 300 s claim lease for in-flight messages and the 120 s run lease for an open chunk. A message killed between its attempt row and the SES call becomes UNKNOWN_ACCEPTANCE without having been sent, held with no tenant action (G-W17) | Low/Medium | No (by design: never a duplicate). Owner awareness; build the tenant manual decision (G-W17) |
| F9 | The warm-up 30 % account share caps one workspace at **15,000 a day with today's 50,000 quota**. A 20,000-recipient campaign needs `accountDailyQuota` ≥ 66,667 (P3-AWS3), or it runs over two days | Business | n/a (setting) |
| F10 | Account headroom read grows with all past sends (B5) | Medium | **Partly: 0204** (§7) |
| F11 | Throttling spends attempt budget (5 attempts), so a long SES throttling period could fail messages (`ATTEMPTS_EXHAUSTED`); 0 occurred here | Low (the limiter kept the rate below 14/s) | No. Consider not counting `SES_THROTTLED` against the budget, like the hold codes |
| F12 | Fairness is equal turns, not weighted by plan (P3_PLAN §6.5 weights and per-tenant campaign bucket not built) | Known (WP-3F §8) | No |

## 6. Recommendations

1. **Before phase F (RLS enforcement):** fix F1 (move tenant attempt-evidence reads off the runtime login, or add tenant policies on `comm.attempt`) and F2 (a normalised-email column with a plain index). Re-run this script with `P3P_GW1_STRICT=1` as the acceptance test.
2. **Pools:** `DATABASE_POOL_MAX=10` per CRM process and the comm pool of 3 (ceiling 5) are enough at this load (24 connections peak across three processes). Keep them. The PostgreSQL `max_connections` need comes from the number of processes × 2 pools × 10. With web, worker and sender on the VPS this stays well below 100.
3. **Chunk size:** keep 100 (WP-J's per-call limit). The chunk cost is dominated by per-recipient lookups (F2), not by the chunk overhead. With F2 fixed, a chunk should take about 0.1–0.2 s at any workspace size.
4. **Per-tenant queued bound:** the default 2,000 (P3_PLAN: about 10 min of the tenant's rate, minimum 500, maximum 5,000) is right for 14/s. The bound held exactly at 500. Revisit after a quota increase.
5. **Dispatch:** fix F4 before asking AWS for a higher send rate. Otherwise one run cannot use more than about 12/s.
6. **Projection:** raise the registered `limit` to 500 or loop within a 4 s budget (F5). The send rate and the event rate must match.
7. **Indexes:** 0204 (applied). For F2 a plain index on a stored normalised column. The headroom read should eventually come from a bounded source: the limiter's Redis rolling count published in `comm.service_heartbeat` (G-W8), or a per-minute rollup, rather than a 24 h join.
8. **Pause handling:** re-queue held rows on resume (F7) and alert operators that a restart is needed until an automatic resume exists.
9. **Owner decision:** the account quota setting and the 30 % share (F9) decide how large a single campaign can be per day.

## 7. Fix applied

**Migration 0204** (`migrations/0204_comm_attempt_result_finished_idx.sql`): `create index if not exists attempt_result_finished_idx on comm.attempt_result ("finishedAt")`.
- Idempotent. Lock and statement timeouts set. No grants or RLS changes.
- **Applied by the non-superuser migration owner** after hardening (`P3P_MIGRATE_ONLY=1` run): HARDENED kept, rerun skipped, 0205 applied after it.
- Effect, measured on a synthetic copy of the two tables with the production query:
  - 1.5 M rows (50k in the last 24 h): 101 ms → 72 ms;
  - 6 M rows: **385 ms → 229 ms**.
- The `comm.attempt_result` side becomes a range scan of the last 24 h. The hash join still scans `comm.attempt`, so this is a partial fix (F10, recommendation 7).
- It is not part of the full run's evidence: within one day every row is inside the 24 h window, so the index cannot show a gain there.
- Release: before the CRM image, with 0205. On a large table, build it with `CREATE INDEX CONCURRENTLY` under the same name first; the migration then skips it.

Nothing else was changed. Everything in §5 marked "No" is reported, not fixed.

## 8. Checks run

| Check | Result |
|---|---|
| `scripts/comm-load-e2e.ts` at scale 1 | **PASS**, 10 checks, 3,345 s; DB/role count after cleanup 0:0 |
| Same, `P3P_MIGRATE_ONLY=1` with 0204 | PASS (0204 + 0205 by the owner, HARDENED, rerun skipped) |
| Dry runs at 5 % scale | 7 runs while building the script. They found F1, F3 and the moving-tree problem; the last two passed phases 0–3 |
| `npx tsc --noEmit -p .` | 0 errors (14 Dec, after the run) |
| `npm run typecheck:comm` | 0 errors |
| `npx eslint scripts/comm-load-e2e.ts` | clean |
| `vitest` | not run (no unit code changed; the script is a native check) |

## 9. Not done, and limits

- **No CRM web traffic or P0 busy-hours baseline**, so the T28 "CRM p95 within 10 %" part of exit item 1 is **not measured**.
- **No production dark-deploy run to the SES simulator.** It needs the owner's approval for that run (P3_PLAN §4.1).
- **One laptop, one run per scenario.** No repetition and no variance. Every process shared 8 cores with the database. Production has network hops and a shared VPS.
- **A stand-in, not SES.** Real SES response shapes, latencies (here under 5 ms) and throttling behaviour are not validated. Event shapes are synthetic rows in `comm.provider_event_inbox`, so SQS intake was not exercised.
- **The worker cadence was faster than production** (2 s instead of 30 s / 60 s). Production adds up to 60 s before expansion starts and up to 30 s before each dispatch pass.
- **Not covered:** recurring campaigns, A/B remainders and resends under load. Opens and clicks were not tracked (`COMM_CLICK_TRACKING` stays off); timelines and automations were not driven (`syncMessageTimelines`, engagement jobs).
- **Large workspaces:** F2 was measured at 20k leads and extrapolated from a synthetic 200k query. A real 200k-lead workspace was not run.
- **The tenant runtime login had the comm reader grant** (F1). The run therefore does not prove G-W1-compliant operation; it proves the opposite.
- **The tree moved during the work.** The full run's evidence is for the snapshot taken on 14 Dec at about 21:37 IST (§2). Later edits by other agents are not covered.
