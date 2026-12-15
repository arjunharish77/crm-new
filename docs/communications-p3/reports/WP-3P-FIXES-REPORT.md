# P3 WP-3P load findings: fixes report

**Date:** 14 December 2026. **Input:** [WP-3P-LOAD-REPORT.md](WP-3P-LOAD-REPORT.md) (findings F1–F12), LEDGER entry P3-20, [P2-P3-REVIEW-FIXES-REPORT.md](../../communications-p2/reports/P2-P3-REVIEW-FIXES-REPORT.md).

**State:** implemented and tested locally only, on a disposable PostgreSQL 16.14 cluster (`unix_socket_directories=''`, port 55820) and a throwaway Redis (6402), Node 24.24.0. Nothing reached SES or AWS (the loopback stand-in only). No VPS, no Docker, no git write, no `npm install`. The dev database was never used. **Not** reviewed, committed, deployed or production-tested. The LEDGER and HANDOFF files, `apps/unnatividya` and the tenant-branding files were not touched; the coordinator records this slice.

**Migration:** none. 0206 was not needed.

## 1. Summary

| # | Finding | Outcome |
|---|---|---|
| F1 | Tenant claims read `comm.attempt` on the runtime login | **Already fixed** by review I-1 (`tenantEvidenceReader`). Verified: the load e2e now runs **without** the comm reader grant on the runtime login (removed from the script, asserted at start and end). |
| F2 | RLS disables the `lower(btrim(email))` index | **Not implemented** (as instructed). Design note for phase F in §9. |
| F3 | Reconciliation flags event-resolved UNKNOWN captures | **Fixed.** Acceptance proven by a matched provider event or a manual "treat as sent" decision counts. Load run: reconciliation **clean** (0 mismatches; 10 event-resolved captures recognised). |
| F4 | A run is capped near 12/s by its idle 120 s lease | **Fixed.** A pass hands its leases back when it ends. Load run: 102.8/s for one run before the SIGKILL (was 13.5/s); five runs drained at ~117/s (was ~27/s). WP-3F e2e 17/17. |
| F5 | Projection capped at 20 events/s | **Fixed.** The job loops batches of 500 within a 4.5 s budget per 5 s tick. Load run, measured in the job's own tick shape: **217.5 events/s** (target ≥ 200). |
| F6 | Runtime-role check = 20–25 % of DB time | **Not fixed as asked — owner decision needed.** A per-connection or per-process cache would weaken the guarantee (§5). Only the three context settings now share one round trip. |
| F7 | After an account pause the sender needs a restart; held mail waits 300 s | **Fixed.** Automatic resume when GetAccount reports `SendingEnabled` again (probed every 10 s while paused); account-pause hold 20 s. Load run: recovered **without a restart**, 55/55 held messages sent once, first send 5.6 s after the resume. |
| F8–F12 | Other findings | Listed with recommendations in §8 (none was small and clearly safe enough to change here). |

## 2. F3: reconciliation recognises acceptance evidence

**Change** (`src/lib/server/comm-credit-reconcile.ts`). `findCreditMismatches` still compares captures with ACCEPTED attempt results. A `CAPTURE_WITHOUT_ACCEPTANCE` candidate is then dropped (and counted in `acceptedByOtherEvidence`) only when its outbox row has an acceptance time and either:

- **a provider event**: a `CommunicationEventProjection` row matched **this** message (`matchedScope = 'TENANT'`, `matchedId` = the outbox id) from an inbox event carrying **the same provider message id** as the outbox row, with status PROJECTED / IGNORED_SIMULATOR, or QUARANTINED `STATUS_CONFLICT` (the late evidence recorded on a closed message, review M-2); or
- **a manual decision**: status SENT with error `MANUAL_TREATED_AS_SENT`. This is the platform decision's code; the tenant action is G-W17 and not built yet.

Other kinds (`ACCEPTED_WITHOUT_CAPTURE`, `RELEASED_BUT_ACCEPTED`) are never excused. The lookup runs only for the candidates, through the inbox's provider-message-id index, never as a scan of the projection table. The `comm` probe now also requires `provider_event_inbox`, which the CRM reader grant already covers.

**Tests.** `tests/comm-wp3p-reconcile-evidence.test.ts` (4): event-resolved and manually resolved captures are not flagged, one without evidence still is; the evidence query is fenced (acceptance time, this message, its provider id); other kinds are never excused; the comparison is skipped without read access. Native: load e2e phase 4 asserts 0 mismatches and that the recognised count equals the event-resolved UNKNOWN messages.

## 3. F4: the dispatch pass hands its run leases back

**Change** (`src/lib/server/communication-campaign-execution.ts`). `dispatchCampaignRuns` records every run it took a turn for. After the pass loop, `releasePassLeases` clears `leaseOwner` / `leaseUntil` on those runs **where the lease is still this owner's** (`… and "leaseOwner" = $3`), one short transaction per run in that run's workspace scope. A failed release is logged; the lease then simply expires as before.

**Why the guarantees hold.**

- No double send does not depend on the lease being held between passes. A chunk's membership and order are frozen on the recipient rows before the intent call, and its idempotency keys are fixed (`cr:<runId>:<chunkNo>`). Whoever takes the run next finishes an open chunk from the outbox by key, and WP-J answers duplicates, never a second row.
- The next owner takes generation + 1, so a late link or abandon of the older generation is fenced (unchanged).
- The release runs after the loop, so nothing of this owner is in flight for those runs. A WAITING turn already released its lease the same way before this change.
- A crashed worker never reaches the release: its lease still expires after 120 s (crash recovery unchanged, proven by the SIGKILL in the load run).

**Tests.** `tests/comm-wp3p-dispatch-lease.test.ts` (4): released at the end of the pass for exactly the runs it touched, in each run's scope, fenced on the owner and after the last turn; untouched runs are never released; a lease another owner holds is left alone; a failed release does not fail the pass. The **WP-3F e2e** (`scripts/comm-campaign-execution-e2e.ts`) was re-run: **17/17 PASS** (crash after the intent, crash after the freeze, pause/resume, cancel, budget, warm-up, fairness, stall alert). Its port guard now also accepts the WP-3P range 55820–55829 and Redis 6402, so it could run on this cluster without touching other agents' ports.

## 4. F5: projection loops batches within its tick

**Change.**

- `src/lib/server/comm-projection.ts`: `projectProviderEvents` takes `timeBudgetMs` (1–60,000). With a budget it loops batches of `limit` until one of three things happens:
  - a batch finds fewer rows than `limit` (drained);
  - every row of a batch was held by another runner (no spinning);
  - the budget is used up.

  Each batch has its own discovery and connection, and each row its own transaction, exactly as before. An explicit full sweep applies to the first batch only. Without a budget it is one batch, as before. New constants: `COMM_PROJECTION_JOB_LIMIT` = 500 and `COMM_PROJECTION_JOB_TIME_BUDGET_MS` = 4,500.
- `scripts/worker.ts`, only the `communications.projectProviderEvents` entry: `projectProviderEvents({ limit: 500, timeBudgetMs: 4_500, unmatchedWindowMs: … })`.
- `src/lib/server/job-registry.ts`, only that entry's description (repeatMs stays 5 s).

The projection was already safe to run on several workers at once (advisory try-lock per row), so a tick that overlaps the next is harmless.

**Tests.** `tests/comm-wp3p-projection-loop.test.ts` (6): loops until a short batch; stops at the budget; stops when every row is held elsewhere; one batch without a budget; refuses invalid budgets; the worker entry and registry use the job constants. Native: load e2e phase 1 projects the 5,000 DELIVERY events in the job's own shape (one call per 5 s tick, idle time counted).

## 5. F6: runtime-role check. Not cached, and why

**What was asked:** cache the result per pooled connection, or once per process plus on reconnect, on the premise that "role/privilege changes require a reconnect or a re-check on pool error".

**That premise does not hold in PostgreSQL.** `GRANT role`, `REVOKE`, `ALTER ROLE … SUPERUSER/BYPASSRLS/CREATEROLE/CREATEDB`, `ALTER TABLE … OWNER TO`, `CREATE FUNCTION … SECURITY DEFINER` and `GRANT EXECUTE` all take effect in sessions that are **already open**. A cached answer on a pooled connection would therefore keep tenant work running on a login that has just become privileged, until that connection happened to be replaced. The pool does not replace a healthy connection, and no error occurs. B06 states "is not cached across transactions" for this reason. The existing native checks (`scripts/lib/function-permission-check.ts`, `scripts/communications-p0-isolation-check.ts`) make the role unsafe while the pool is open and expect the next transaction to be refused, so a cache would fail them.

New native proof, `tests/db-runtime-role-check.test.ts`, run on the disposable cluster: one open runtime connection, the role made unsafe in **11** ways, each seen by the very next check and cleared when undone:

- the four role attributes;
- owner membership;
- owning one table, directly or via a group;
- a privileged group;
- a public definer, directly, through an inheriting group, or by turning an existing helper into a definer;
- plus temporary-catalog shadowing.

A named prepared statement (to skip planning) was also rejected: injected SQL on the same connection could `DEALLOCATE` it and `PREPARE` a spoof under the same name.

**What was tried, measured** (pgbench, simple protocol as node-pg uses, PG16.14 on this laptop):

| Variant | 1 client | 8 clients |
|---|---|---|
| Current query | 0.73 ms | 1.09 ms |
| Rewrite: one membership set, owner dependencies via `pg_shdepend`, CTEs | 1.06 ms | 1.84 ms |
| Rewrite: membership array only | 0.73 ms | 1.08 ms |

- The pg_shdepend rewrite was equivalent (the 11-state native test returned the same values for both) and faster when prepared (0.43 vs 0.60 ms), but its planning (≈1.5–2 ms) makes it slower per call. It was reverted after the first load run showed it at 0.97 ms mean against 0.65 ms for the current query in run 2.
- The query is planned and executed on every call; the `pg_class` and `pg_proc` scans cost ≈0.3–0.4 ms each. No exact rewrite is materially cheaper.

**What was changed:** `src/lib/db/transaction.ts` sets `app.tenant_id`, `app.user_id` and `app.role_id` in **one** statement (`RESTRICTED_CONTEXT_SQL`) instead of three. That is 2 fewer round trips per restricted transaction (≈7 per message). `runtime-role.ts` exports the unchanged SQL as `RUNTIME_ROLE_CHECK_SQL` and documents the decision. `tests/db-restricted-transaction.test.ts` and `tests/db-query-tenant-rls.test.ts` were updated for the single statement.

**Measured share now** (run 2, phase 1): the check is still the top statement, 23.6 s of 66.7 s of DB time (35 %), 0.65 ms mean, 36,330 calls for 5,000 messages.

**Owner decision needed (B06 amendment).** Options, cheapest first:

- **(a) Bounded-staleness cache.** Every transaction re-checks the cheap, change-prone part: the role attributes, privileged membership, schema owner and the membership set (measured **0.047 ms** including the round trip). The two catalog scans (table ownership, callable definers) are cached per connection, keyed by backend pid and membership set, for a maximum age (e.g. 30–60 s), and dropped on any connection error.
  - Residual risk: for up to that age after an `ALTER TABLE … OWNER TO <runtime>` or a new callable public definer, an open connection keeps working.
  - The B06 native checks would need to wait out the age or use fresh connections.
- **(b) Fewer scoped transactions per message.** The claim, eligibility, payload and outcome paths open about 7, so batching them cuts the multiplier with no change to the guarantee.
- **(c) Accept the cost.** At phase F scale, measure on the VPS first (B06 already lists "catalog cost/production pool budget" as a release gate).

## 6. F7: automatic resume after an SES account pause

**Change** (`apps/communications`).

- `ses/pause-watch.ts` (new), `createAccountPauseWatch`:
  - while an adapter is latched on an **account-pause** code (`SES_SENDING_PAUSED`, `SES_ACCOUNT_SUSPENDED`), or the quota monitor reports `SENDING_DISABLED`, it asks for a fresh GetAccount every **10 s** instead of waiting for the 5-minute quota refresh;
  - on a reading with `SendingEnabled = true` it calls `resume()` on the latched adapters, platform and tenant;
  - CONFIGURATION latches are never cleared automatically;
  - if SES keeps refusing right after an automatic resume, the next one backs off (10 s, 20 s, … at most 5 min).
- `sender-dispatch.ts`: builds the watch with the platform adapter and the tenant adapter, starts it with the dispatcher and stops it on drain. The tenant claim gate (`includeTenant`) and the readiness check follow `pausedReason()`, so tenant claims resume with the adapter.
- `ses/errors.ts`: account-pause hold **20 s** (`SES_ACCOUNT_PAUSE_HOLD_SECONDS`); configuration holds stay 300 s. `adapter.ts` and `tenant-adapter.ts` use `sesPausedHoldSeconds(paused)` for locally refused sends.
  - While the account is paused nothing is claimed (the limiter has no safe capacity), so the short hold does not churn.
  - The CRM side is unchanged: hold codes still spend no attempt budget.

**Safety.**

- `resume()` only clears the local latch. A held message was never accepted: SendingPausedException is SES refusing the request, and a latched adapter makes no call. Sending it later goes through the normal claim, attempt fence and attempt row, so nothing can be sent twice.
- UNKNOWN_ACCEPTANCE messages are not touched.

**Tests.**

- `tests/communications-service/ses/pause-watch.test.ts` (7): probes only while paused or disabled; resumes both adapters on `SendingEnabled`; recovers a sender started while paused; never clears a configuration latch; back-off; hold values; wiring.
- Updated: `ses/errors.test.ts`, `ses/adapter.test.ts` (account pause 20 s; configuration latch still 300 s).
- `test:comm` with PG and Redis: **49 files passed, 1 skipped** (`pg-inbox-writer-native`, which needs a separately migrated database and is untouched); **572 tests passed, 8 skipped**.
- Native: load e2e phase 3 (below).

## 7. Proof: load e2e at reduced scale

**Setup.**

- `scripts/comm-load-e2e.ts` with `P3P_SCALE=0.25`, giving workspace L 5,000 leads, F1–F5 500/750/1,000/1,500/2,500, P 1,500 and W 800.
- `P3P_FAIR_WINDOW_MS=60000`, `ENFORCE_TENANT_RLS=true`.
- **The runtime login has no comm reader grant**, asserted at the start and the end.
- Disposable PG16.14 on 55820 (`shared_buffers` 128 MB, fsync on), Redis 6402, Node 24.24.0.
- All files written to an `lf-` scratch folder (the script now takes `p3p-*` or `lf-*` and prefixes every file with it), removed afterwards.

**Two runs, both PASS 10/10**, generated DB/role count 0:0 after each:

- Run 1 (847 s) used the reverted F6 rewrite.
- Run 2 (840 s) is the final tree.

Figures below are from run 2; run 1 agreed within a few percent on F3/F4/F5/F7.

| Item | Before (full-scale report) | After (run 2, scale 0.25) |
|---|---|---|
| **F4** run throughput before the SIGKILL | 13.5/s (20k leads) | **102.8/s** (run 1: 95.7/s); bursts up to 124/s |
| F4 five runs drained at the raised rate | ~27/s (787 s for ~21k) | **~117/s** (48 s for ~5,600) |
| F4 first to last (includes the 300 s claim-lease tail after the SIGKILL) | 12.4/s | 15.6/s (95 % of sends at 28.6/s within 166 s) |
| **F5** projection in the registered job's shape | ceiling 20/s (limit 100 per 5 s); tight loop 228/s | **217.5 events/s** over 5 ticks of 5 s (14 batches); run 1: 213.4/s |
| **F7** recovery after the 20 s account pause | sender restart required; held mail sent 280–299 s after the restart | **no restart**; 2 automatic resumes (platform, tenant); first send 5.6 s after the resume; **55/55** held messages sent once by 74.7 s; 0 failed, 0 sent twice |
| F7 auth during phase 3 | p95 278 ms, p99 300.4 s | p95 11.8 s, p99 23.2 s (273 intents, of which ~20 were created during the 20 s pause; the pause itself delays them) |
| **F3** daily reconciliation | 10 false `CAPTURE_WITHOUT_ACCEPTANCE` | **0 mismatches**; 10 event-resolved captures recognised; with stale=0 only the 10 dropped-5xx `AGED_HOLD` |
| Duplicates after SIGKILL / throttle / 5xx / pause | 0 | 0 (5,000 L intents, 0 called twice; 5xx never retried) |
| Captured = accepted | exact | exact in all 8 workspaces |
| Auth p95 (phases 0 / 1 / 2) | 269 / 263 / 250 ms | 264 / 269 / 251 ms |
| Fairness (60 s window) | Jain 0.9964 (240 s) | Jain 0.9616; queued bound 500 held (444/500/500/500/500) |
| Postgres connections | max 24 | max 23 |

The F4 comparison is not like for like: smaller workspaces have cheaper chunks because of F2. The duty cycle is the point. Chunks now follow each other across passes (2 s worker cadence in the harness, 30 s in production), instead of 25 s bursts separated by up to 120 s of idle lease.

## 8. Other findings

| # | Recommendation |
|---|---|
| F8 (crash waits out the 300 s claim lease / 120 s run lease; a message killed between attempt row and SES call is UNKNOWN with no tenant action) | By design (never a duplicate). Build the tenant manual decision (G-W17); when it lands, use error `MANUAL_TREATED_AS_SENT` so F3's evidence rule recognises it. |
| F9 (the 30 % warm-up share caps a workspace at 15,000/day at a 50,000 quota) | Owner setting (Q13 / P3-AWS3). No code change. |
| F10 (the 24 h headroom join grows with history) | 0204 covers the `attempt_result` side; the join to `comm.attempt` still scans. A query tweak does not help, because within a day every row is in range. Recommend a bounded source: a per-minute rollup or the limiter's Redis rolling count in `comm.service_heartbeat` (G-W8). Not small. |
| F11 (throttles spend attempt budget) | Not changed: it alters P1 retry semantics (`COMM_MAX_ATTEMPTS`). Recommend treating `SES_THROTTLED` like the hold codes (no budget spent, still bounded by expiry), with an owner ruling. 0 `ATTEMPTS_EXHAUSTED` in both runs. |
| F12 (equal turns, not weighted) | Known (WP-3F §8, P3_PLAN §6.5); a feature, not a fix. |

## 9. F2 design note (phase F; not implemented)

**Problem.** Under the restricted login, `lower(btrim(email))` is not LEAKPROOF, so the `("tenantId", lower(btrim(email)))` expression index (`Lead_dup_email_idx`, 0117) cannot be used below the RLS qual. In run 2 that lookup was the second statement in phase 1: 0.70 ms × 20,101 calls at 5,000 leads; at 200k leads it would be ≈31 ms per call.

**Design.**

1. **Column.** `alter table "Lead" add column if not exists "emailNormalized" text` (nullable, no default, so a metadata-only change with no rewrite). Its value is exactly `lower(btrim(email))`, so query semantics are unchanged.
   - Not a stored generated column: adding one rewrites the table under ACCESS EXCLUSIVE.
2. **Trigger.** `BEFORE INSERT OR UPDATE OF email ON "Lead"` sets `NEW."emailNormalized" := lower(btrim(NEW.email))`.
   - SECURITY INVOKER with a fixed `search_path`, so the runtime guard's callable-definer check stays clean.
   - Owned by the schema owner, idempotent (`create or replace`, `drop trigger if exists`).
3. **Batched backfill**, outside the migration transaction: the runner uses `--single-transaction`, so it cannot loop with commits.
   - A script or job (e.g. `scripts/backfill-lead-email-normalized.ts`, or a housekeeping step until done) updates 5,000 rows at a time: `where id in (select id from "Lead" where "emailNormalized" is distinct from lower(btrim(email)) limit 5000)`.
   - Each batch is its own transaction with lock/statement timeouts, safe to rerun, and reports the remaining count.
   - The trigger keeps new writes correct during the backfill.
4. **Index.** `create index concurrently if not exists "Lead_tenant_email_normalized_idx" on "Lead" ("tenantId", "emailNormalized")`, built in a runbook step, because CONCURRENTLY cannot run in a transaction. The migration then carries `create index if not exists` under the same name, which it skips (the 0204 pattern).
   - Equality on a plain text column uses `texteq`, which is LEAKPROOF, so the planner can use the index under RLS.
   - Drop `Lead_dup_email_idx` only after every reader has switched.
5. **Queries that switch** to `"emailNormalized" = any($2)`:
   - `contact-flags.ts leadsWithAddress`, which serves the WP-J intent and claim eligibility, the Do-not-Email fact address-wide (review I-2), the legacy B10 enqueue/claim and the routed path;
   - `lead-identity.ts` (the email branch of identity matching used by `forms-postgres.ts` and the duplicate rules) and the duplicate-rule lookups that rely on 0117's index.
   - `platform-comm-console.ts` reads `"User"`, not `"Lead"`, on the system pool, and is not affected.
6. **Acceptance.** Run `comm-load-e2e.ts` in strict mode (now the default: no runtime comm grant), plus a synthetic 200k-lead workspace EXPLAIN under the restricted login showing an index scan; DNC and duplicate-rule e2e both RLS modes.
7. **Order.** Column + trigger migration, then the CONCURRENTLY index, then the backfill to zero, then the code switch, then later drop the old index. All before `ENFORCE_TENANT_RLS=true` in production.

## 10. Files changed

- **Source:**
  - `src/lib/server/comm-credit-reconcile.ts` (F3);
  - `src/lib/server/communication-campaign-execution.ts` (F4);
  - `src/lib/server/comm-projection.ts` (F5);
  - `src/lib/db/transaction.ts` and `src/lib/db/runtime-role.ts` (F6: one context statement; check SQL unchanged, exported and documented);
  - `apps/communications/src/ses/pause-watch.ts` (new), `ses/errors.ts`, `ses/adapter.ts`, `ses/tenant-adapter.ts`, `sender-dispatch.ts` (F7).
- **Registration** (only the projection entry): `scripts/worker.ts`, `src/lib/server/job-registry.ts` (description).
- **Scripts:**
  - `scripts/comm-load-e2e.ts`: no runtime comm grant, asserted; `lf-` prefix support; F5 job-shape measurement; F7 no-restart recovery asserts; F3 clean-reconciliation asserts; `P3P_GW1_STRICT` removed.
  - `scripts/comm-campaign-execution-e2e.ts`: port/Redis guard also allows 55820–55829 / 6402.
- **Tests:**
  - new: `tests/comm-wp3p-reconcile-evidence.test.ts`, `tests/comm-wp3p-dispatch-lease.test.ts`, `tests/comm-wp3p-projection-loop.test.ts`, `tests/db-runtime-role-check.test.ts` (unit + native, gated by `RUNTIME_ROLE_TEST_ADMIN_URL`), `tests/communications-service/ses/pause-watch.test.ts`;
  - updated: `tests/db-restricted-transaction.test.ts`, `tests/db-query-tenant-rls.test.ts`, `tests/communications-service/ses/errors.test.ts`, `tests/communications-service/ses/adapter.test.ts`.

## 11. Checks run

| Check | Result |
|---|---|
| `scripts/comm-load-e2e.ts`, scale 0.25, 60 s fairness window, no runtime comm grant | **PASS 10/10** twice (847 s, 840 s); 0:0 left |
| `scripts/comm-campaign-execution-e2e.ts` (WP-3F) | **17/17 PASS** twice (before and after the F6 revert); 0:0 left |
| `test:comm` with PG + Redis | 49 files passed, 1 skipped (inbox-writer native, needs its own migrated DB); 572 tests passed, 8 skipped |
| Related CRM suites (`tests/comm-*`, `db-*`, `communication*`, `log-redaction*`, job-registry, worker) incl. the native F6 test | 122 files passed, 2 skipped (the projection/simulator native tests, which need their own DB URLs); 1,728 tests passed |
| `tests/log-redaction-guard.test.ts` | 4/4 |
| `npx tsc --noEmit -p .` | 0 errors |
| `npm run typecheck:comm` | 0 errors |
| eslint on every changed file | clean |
| `npm run lint:crm` | clean |
| `npm run env:check` | all documented (70 CRM, 30 service settings) |

## 12. Not done, and limits

- **F6 is not reduced in the way asked.** It needs the owner decision in §5.
- F2 is a design only (§9). F8–F12 are recommendations (§8).
- One laptop, reduced scale (5,000-lead large campaign, 60 s fairness window), two runs. No production dark deploy, no CRM web latency (T28). Same caveats as the load report (stand-in, not SES; synthetic events; faster worker cadence than production).
- The F7 automatic resume depends on SES GetAccount reporting `SendingEnabled = false` during an account pause, as the stand-in does. A configuration-set-level pause that SES reports with the same exception while GetAccount stays enabled would cycle through resume and re-latch, with back-off to 5 minutes. That is bounded, never a duplicate, and logged as `ses_sender_auto_resumed`. Real-SES behaviour is unverified.
- Not committed, not deployed. The LEDGER and HANDOFF were left for the coordinator.
