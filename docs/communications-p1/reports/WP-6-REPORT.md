# WP-6 report: dispatcher and distributed rate limiter (P1-2.7, P1-2.8)

**Date:** 13 December 2026. **State:** implemented locally, then tested locally. Not reviewed, committed, deployed or integration-tested. Not wired into `service.ts` (the coordinator does that; see §6). No AWS call, no CRM call, no production or VPS access, no git write, no npm install.

**Every threshold is PROPOSED.** The quota behaviour and the auth latency targets come from the P1_PLAN amendment block. They still need the owner's confirmation, so each one is a setting whose default is the proposed value. The code comments say they are proposed.

## 1. Files (all new)

### Service: `apps/communications/src/limits/`

| File | What it does |
|---|---|
| `settings.ts` | `LimiterSettings` and `LatencyTargets`, the proposed defaults, setting names (`LIMITER_SETTING_NAMES`, `LATENCY_TARGET_NAMES`), and loaders that validate values and reject bad ones by setting name only |
| `budget.ts` | Pure budget arithmetic (`computeBudget`) and the workload-to-class mapping (`limitClassFor`: auth, shared, or none) |
| `store.ts` | The `LimiterStore` interface and the minute-bucket model |
| `lua.ts` | The Lua scripts: `ACQUIRE`, `SEED`, `ADD_USAGE`, `TOP_UP`, `USAGE` |
| `redis-store.ts` | `RedisLimiterStore`: runs the Lua scripts with EVALSHA and falls back to EVAL on NOSCRIPT. Keys are scoped by account and region. Also `createLimiterRedis`, a client that fails fast |
| `memory-store.ts` | `MemoryLimiterStore`: a line-for-line JavaScript port of the Lua, for tests and the harness. It can simulate an unavailable Redis (`fail`) or an emptied one (`flush()`) |
| `quota.ts` | `createQuotaMonitor`: refreshes `GetAccount` every 5 min, applies the staleness rules, persists the last reading, and alerts when the quota is lowered |
| `usage-rebuild.ts` | `UsageRebuildSource` and `createAttemptUsageSource(pool)`: per-minute recipient counts from `comm.attempt` (0172) |
| `alerts.ts` | `PlatformAlertSink` (the interface to the CRM), `logAlertSink`, the pure threshold state machine `evaluateThresholds`, and `createAlertEmitter` (usage and operational alerts with deduplication) |
| `limiter.ts` | `createRateLimiter`: the normal Redis mode, the rebuild-before-send step, the Redis-down local fallback and the no-safe-capacity checks |
| `index.ts` | Public exports |

### Service: `apps/communications/src/dispatch/`

| File | What it does |
|---|---|
| `types.ts` | The interfaces other work packages implement: `CrmOperations` (WP-5 on the CRM side, WP-3 HTTP client), `DispatchSender` (WP-7 adapter), `AttemptStore`, `DispatchMetrics`. Also `CrmOperationError` |
| `attempts.ts` | `createPgAttemptStore(pool)` for `comm.attempt` / `comm.attempt_result`. Also `newCommId` and `attemptNumberFor` |
| `pipeline.ts` | `processClaim`: the fixed nine-step send pipeline, and `normalizeOutcome` |
| `claim-loop.ts` | `createClaimLoop`: one loop per workload, with a backlog cap, a limiter check, and exponential backoff with jitter |
| `queues.ts` | The six BullMQ workload queues, job options, `claimJobId`, `createBullConnection`, and a snapshot for health |
| `reporter.ts` | `createOutcomeReporter`, which keeps failed reports pending and retries them (Redis ZSET or memory), plus a sweep at startup |
| `runtime.ts` | `createDispatchRuntime`: BullMQ workers and claim loops for the enabled workloads, the reporter, graceful drain, and `queueAgesMs()` for the heartbeat |
| `metrics.ts` | `MemoryMetrics` and percentile helpers (numbers only) |
| `index.ts` | Public exports |

### Tests: `tests/communications-service/limits/`

- `budget-settings.test.ts` (7 tests)
- `alerts-quota.test.ts` (8)
- `store-conformance.test.ts`: the same scenario list runs against the memory store (9) and the real Lua store (10, only when Redis is set)
- `limiter.test.ts` (13)
- `usage-rebuild-pg.test.ts` (3, only when PG is set)
- `pg-fixture.ts`: a disposable database with 0172 applied verbatim and a login shaped like `comm_service`

### Tests: `tests/communications-service/dispatch/`

- `pipeline.test.ts` (15)
- `claim-loop-reporter.test.ts` (8)
- `recovery.test.ts` (2)
- `performance.test.ts` (2 inline, plus 1 BullMQ test that runs only when Redis is set)
- `attempts-pg.test.ts` (4, only when PG is set)
- `runtime-redis.test.ts` (4, only when Redis is set)
- `fakes.ts`: a fake CRM that implements claim, lease, fence, the open-attempt rule and fair claims; a fake SES; a memory attempt store
- `harness.ts`: the full stack in inline mode or BullMQ mode, plus the performance harness

The Redis and PostgreSQL tests are skipped unless `COMM_TEST_REDIS_URL` / `COMM_TEST_PG_ADMIN_URL` are set. The default suite stays hermetic, as `tests/setup.ts` requires.

**No existing file was changed.**

## 2. Limiter algorithm

### Budget

The budget is computed for every acquire from the effective quota (`budget.ts`):

| Quantity | Formula | At 14/s and 50,000/day |
|---|---|---|
| Effective rate R | `MaxSendRate × f` (f = 1, or 0.5 when stale) | 14 |
| Effective daily D | `Max24HourSend × f` | 50,000 |
| Auth reserve rate | `min(R, ceil(max(1, 0.20 × R)))` | **3/s** |
| Shared rate | `R − auth reserve rate` | 11/s |
| Auth daily reserve | `min(D, ceil(0.10 × D))` | **5,000** |
| Non-auth daily cap | `D − auth daily reserve` | 45,000 |

- **Buckets:** two token buckets, `auth` and `shared`, each with a capacity of rate × `COMM_RATE_BUCKET_SECONDS` (default 1 s, never below 1 token). Together they refill at R.
- **Non-auth workloads** (interactive, transactional, campaign) draw only from the shared bucket. They stop when **total** 24 h usage (auth included) reaches the non-auth daily cap, so the last 10 % of the day always stays for auth.
- **Auth** draws from its own bucket first, then borrows from the shared bucket. It may use the whole daily D.
- **Counting:** recipients are counted, not API calls. In P1 one attempt has one recipient.

### State in the comm Redis

Keys are `comm:limits:<account>:<region>:…`, because SES quotas are per account and region:

- `meta`: the `rebuilt` marker.
- `usage`: minute buckets `m<epochMinute>` plus running `total` and `oldest` fields.
- `bucket:auth`: `tokens` and `ts`, plus `hold` (see the auth priority hold below).
- `bucket:shared`: `tokens` and `ts`.
- `quota`: the last good `GetAccount` reading and when it was read.
- `alerts`: the threshold state.

### The Lua scripts (`lua.ts`)

Each script runs atomically.

**Shared `prune` / `count` helpers:**
- `prune` drops a minute bucket only when the whole minute is older than 24 h. The window can therefore be up to 1 minute longer than SES's, which over-counts and never under-counts. After a long idle period it resets the window in one step.
- `count` books recipients into a minute bucket, clamped into the window.

**`ACQUIRE`** takes: `nowMs, cls, n, authRate, sharedRate, authCap, sharedCap, daily, nonAuthCap, window, holdMs`. In order, it:
1. Answers `REBUILD_REQUIRED` if the `rebuilt` marker is missing.
2. Answers `NO_CAPACITY` for a shared request when the shared rate is 0.
3. Prunes the window and refills both buckets (tokens grow by elapsed time × rate and are clipped to capacity, so a lowered quota clips them at once).
4. Checks the daily limit: `total + n` against `daily` for auth, or against `nonAuthCap` otherwise. Over the limit, it answers `QUOTA_EXHAUSTED`.
5. Applies the **auth priority hold**: a shared request answers `WAIT` while `bucket:auth.hold > now`.
6. Takes tokens: auth uses its own bucket, otherwise borrows from shared; shared uses the shared bucket only. If n exceeds capacity, a full bucket may go into debt.
7. With no token available, it answers `WAIT ms` (time until the next token). For auth it also sets `hold = now + wait + holdMs`.
8. On success it counts n and answers `GRANTED source total`.

**The other scripts:**
- **`SEED`** writes the usage rebuilt from `comm.attempt` and sets the marker, only once. A second sender gets `ALREADY`.
- **`ADD_USAGE`** adds sends made by the local fallback after Redis comes back.
- **`TOP_UP`** raises the counter to SES `SentLast24Hours` (for example, mail sent outside the service) and never lowers it.
- **`USAGE`** returns the current total.

**Auth priority hold (finding, `COMM_AUTH_PRIORITY_HOLD_MS`, default 250 ms, 0 disables):**
- The first saturated performance run missed the proposed 500 ms processing target: auth p95 was 522 ms inline and 631 ms on BullMQ.
- Cause: auth arrivals averaged exactly the 3/s reserve, and the shared workers took every shared token the moment it refilled, so in practice auth could never borrow.
- Fix: while an auth request is waiting, shared requests yield. Shared tokens build up, auth takes the next one, and shared then uses what remains.
- Result: auth processing p95 fell to 95–97 ms. Shared throughput did not change (about 10.4–10.9/s).
- This is a proposed addition that makes "auth may borrow shared capacity" work in practice. It needs owner confirmation along with the rest.

**Clock:** the caller passes the time (the sender process clock, the same clock as `comm.attempt."startedAt"`).

## 3. Behaviour in each failure case

| Case | Behaviour | Tested by |
|---|---|---|
| Normal, shared saturated | Auth gets ≥ 3/s and borrows from shared through the priority hold. Shared is capped at 11/s. Total stays at or below 14/s plus one bucket of burst | `limiter.test` (reserve, borrowing), store conformance (hold), performance |
| Non-auth reaches 90 % of D | Non-auth gets `blocked QUOTA_EXHAUSTED`. Its claim loop stops claiming for 30 s at a time (`admissible` false), and messages wait in SQL. Auth continues up to 100 % | `limiter.test`, store conformance |
| Auth reaches 100 % of D | Nothing sends. A critical `COMM_NO_SAFE_CAPACITY` alert (`DAILY_QUOTA_EXHAUSTED`) is raised | store conformance, `limiter.ts` |
| Quota never read (or not persisted) | **No safe capacity**: every class is blocked (`NO_SAFE_CAPACITY`), the claim loops stop, and critical `COMM_QUOTA_UNKNOWN` and `COMM_NO_SAFE_CAPACITY` alerts are raised | `limiter.test`, `alerts-quota.test` |
| `SendingEnabled=false` | No safe capacity, as above | `alerts-quota.test` |
| Effective rate 0 for shared (for example 1/s total) | Shared gets `NO_SAFE_CAPACITY` with an alert per class. Auth is still served | store conformance, `limiter.test` |
| Stale quota (`GetAccount` failing) | The last known values apply for 15 min, then 50 % of them. `COMM_QUOTA_STALE` is raised after 60 min, at most once an hour. The limit is never above the last known value. A restarted sender reuses the persisted reading with its original age | `alerts-quota.test`, `limiter.test` (halved throughput, reserve kept) |
| AWS lowers the quota | The next refresh adopts it and raises `COMM_QUOTA_LOWERED`. Reserves are recomputed and buckets clipped. Non-auth stays blocked until usage is back under the new non-auth cap. Auth continues | `limiter.test`, `alerts-quota.test` |
| Comm Redis unavailable | Non-auth is blocked (fail closed) and the claim loop stops claiming it. Auth continues on a **local 1 recipient/s** bucket, capped by the effective rate. A local daily guard applies: the baseline is the last Redis total, or the `comm.attempt` count if Redis was never seen, plus local sends, and never above D. A critical `COMM_LIMITER_REDIS_UNAVAILABLE` alert (once an hour) and an error log are emitted. When Redis returns, local sends are added to the counter before the next acquire and `COMM_LIMITER_REDIS_RECOVERED` (info) is raised | `limiter.test` (three cases) |
| Redis unavailable and SQL unavailable, Redis never seen | Auth is blocked as well (`NO_SAFE_CAPACITY`) | `limiter.test` |
| Redis emptied, or both containers restarted on an empty volume | The `rebuilt` marker is gone, so every acquire answers `REBUILD_REQUIRED`. The limiter rebuilds per-minute usage from `comm.attempt` (this account and region, the last 24 h + 1 min) and seeds it **before any send**, with a warning alert `COMM_USAGE_REBUILT`. The BullMQ jobs that were lost are reclaimed by the CRM after lease expiry | `limiter.test`, `runtime-redis.test` (live FLUSHDB mid-run), `usage-rebuild-pg.test` |
| Rebuild fails (PG down) | Nothing sends (`REBUILD_PENDING`) and a critical `COMM_USAGE_REBUILD_FAILED` alert is raised | `limiter.test` |
| Usage alerts | At 70 / 85 / 95 % of D (severity info / warning / critical), one per threshold per rolling hour, cleared below the threshold − 5 points. State is kept in Redis, so a restart does not repeat an alert | `alerts-quota.test`, `limiter.test` |
| Slow SES call (> 3 s) | `COMM_SES_ACCEPTANCE_SLOW` (warning, once an hour) | `pipeline.test` |

### Dispatcher behaviour

**Pipeline order** (`pipeline.ts`):
1. Pre-checks: lease, expiry, draining, scope.
2. Local open-attempt rule.
3. CRM eligibility.
4. Limiter.
5. Payload.
6. **Insert `comm.attempt`, committed before the provider call.**
7. Provider call, outside any transaction.
8. **Insert `comm.attempt_result`, committed before the report.** Retried at 0, 200 and 800 ms.
9. Report the outcome.

**Failure handling:**

| Situation | Behaviour | Tested |
|---|---|---|
| Ineligible | No attempt and no send | yes |
| Attempt insert fails | No send | yes; also a real FK 23503 on PG |
| Attempt row already exists for this claim generation | Never sends again. The result is re-reported if there is one; otherwise the row is left to the CRM (open attempt becomes `UNKNOWN_ACCEPTANCE` at reclaim) | yes |
| Two workers on the same claim | The unique key `(claimId, generation, attemptNumber)` makes the second insert `DUPLICATE`, so the second worker does not send | yes; also on real PG |
| Sender throws | `UNKNOWN_ACCEPTANCE` (`SEND_THREW`) | yes |
| ACCEPTED without a message id | `UNKNOWN_ACCEPTANCE` | yes |
| Result row cannot be written | **The CRM is not told**, and the open attempt becomes `UNKNOWN_ACCEPTANCE` at reclaim | yes |
| Report fails with a retryable error | Kept pending with backoff (1 s doubling to 5 min, 30 tries). The startup sweep re-reports the last 15 min, and the CRM's `reconcileAttempts` job is the last safety net | yes |
| Report refused with a 4xx | Dropped and logged | yes |
| Limiter blocked, or the wait would run past lease − 20 s | Skipped with no attempt. The lease expires and the message waits in SQL (delayed, never failed) | yes |

**`UNKNOWN_ACCEPTANCE` is never retried.** Four things guarantee it:
- BullMQ `attempts: 1` and `maxStalledCount: 0`;
- the local open-attempt rule;
- the database unique key, which allows one attempt per claim generation;
- the CRM's open-attempt rule.

The hermetic `recovery.test` (queue emptied mid-run, crashes between attempt and result) and the BullMQ `runtime-redis.test` (live `FLUSHDB`) both count fake provider calls and show **no message sent twice**.

**Graceful drain:** claim loops stop at once. Workers finish their active jobs, which are tracked by `Shutdown`, so its drain timeout applies. A job that has not yet written its attempt row stops without sending, and a job past its attempt row completes. In `runtime-redis.test`, every attempt written had its result and its report, and no send started after the drain.

## 4. Performance (simulation; fakes only, no AWS)

**Setup:**
- Quota 14/s and 50,000/day, so the reserve is 3/s and the shared bucket 11/s.
- Shared load: transactional plus campaign at 30/s, plus a 300–400 message campaign backlog, which keeps the shared bucket saturated.
- Auth load: a Poisson process averaging 3/s, so arrivals come in bursts.
- Fake latencies: CRM operations 5 ms; attempt store 2 ms; SES 60–250 ms (uniform).
- Concurrency (defaults): auth 4, transactional 4, campaign 2.
- Auth polls every 250 ms when idle.
- Run: `COMM_PERF_SECONDS=30` with the BullMQ test enabled. Full output was saved at `/private/tmp/claude-502/-Users-arjunh-Documents-crm/6ca1a686-6231-40d6-b1cd-827aaf09fe43/scratchpad/perf-30s.txt`.

Latencies are in ms, with the proposed target in brackets:

| Metric | Saturated, inline (28 s, 83 auth) | Saturated, BullMQ + Lua (27 s, 86 auth) | Normal, inline (shared 4/s; 29 s, 82 auth) |
|---|---|---|---|
| Auth queue wait, intent → claim | p50 124 / **p95 247** / p99 259 [p95 ≤ 5,000 saturated] | p50 126 / **p95 255** / p99 276 [≤ 5,000] | p50 127 / **p95 245** / **p99 259** [p95 ≤ 2,000, p99 ≤ 5,000] |
| Auth processing, claim → SES call | p50 16 / **p95 95** / p99 125 [≤ 500] | p50 18 / **p95 97** / p99 154 [≤ 500] | p50 16 / **p95 46** / p99 64 [≤ 500] |
| Auth limiter wait | p95 59 / max 90 | p95 70 / max 132 | p95 0 / max 1 |
| Fake SES call (not evidence) | p95 221 [≤ 1,500] | p95 241 | p95 245 |
| Auth end-to-end, intent → accepted | p50 298 / **p95 434** / p99 504 [≤ 10,000 saturated] | p50 337 / **p95 456** / p99 529 [≤ 10,000] | p50 294 / **p95 463** / p99 499 [≤ 5,000] |
| Auth messages dropped | **0** | **0** | **0** |
| Throughput | shared 10.86/s, auth 2.96/s, total 13.82/s | shared 10.41/s, auth 3.19/s, total 13.59/s | shared 3.86/s, auth 2.86/s, total 6.72/s |
| Most sends in any sliding 1 s | 24 | 17 | 17 |

**Before the auth priority hold** (same scenario):
- Auth processing p95 was **522 ms inline and 631 ms on BullMQ**, both over the 500 ms target.
- Auth limiter wait p95 was 507 / 615 ms.
- End-to-end p95 was 855 / 909 ms (still within the 10 s target).

**What these numbers do and do not show:**
- They show that the scheduling, queueing and limiter add under 100 ms (p95) to auth under saturation, and that auth is never starved.
- The SES acceptance and end-to-end numbers depend on the fake SES latency and **say nothing about real SES**.
- Real T28 evidence needs group 4 measurements and the real quota.
- The queue wait is dominated by the 250 ms idle poll of the auth claim loop.

## 5. Test results (Node 24.24.0)

| Command | Result |
|---|---|
| `npm run typecheck:comm` | exit 0 |
| `npx tsc --noEmit -p .` | Final run: **0 errors**. An earlier run had 4 errors, all in other agents' in-progress files (`scripts/comm-domain-registry-smoke.ts`, `tests/communications-service/config.test.ts`), none in WP-6 files. They were gone by the final run |
| `npx eslint apps/communications/src/{dispatch,limits} tests/communications-service/{dispatch,limits}` | exit 0, no problems |
| `npm run lint:crm` | exit 0 |
| `npm run test:comm` (hermetic) | Final run: **37 files passed, 4 skipped; 424 tests passed, 30 skipped**. WP-6 accounts for 64 hermetic tests; 22 more need Redis or PG and are skipped here. An earlier run had 3 failures in `config.test.ts` while another agent was editing `config.ts` (WP-7 SES settings); not WP-6 |
| WP-6 tests with Redis (port 6393) and disposable PG16 (port 55442) | **11 files, 86 tests passed, 0 skipped**: Lua conformance, live FLUSHDB recovery, BullMQ dedupe and drain, 0172 inserts as a `comm_service`-shaped login, FK 23503, rebuild SQL |
| Performance, 30 s, BullMQ enabled | 3 of 3 passed (numbers in §4) |
| `npx vitest run` (full suite, once) | **446 files passed, 5 skipped; 5,600 tests passed, 43 skipped**; exit 0 |

**Local services:**
- `redis-server` 8.8.0 ran on 127.0.0.1:6393 with `--save "" --appendonly no` in a scratchpad folder.
- PG16 ran on 127.0.0.1:55442 (`--auth-local=trust --auth-host=scram-sha-256`, password file, no Unix socket).
- Both were shut down and their data folders removed afterwards (verified: nothing listening on either port).
- The dev database was never touched.

**Not validated:**
- the real `comm-redis` container (Redis 7, AOF, noeviction, password);
- the WP-3 HTTP client and the WP-5 CRM operations (fakes only);
- the WP-7 adapter in the pipeline (interface only);
- the full migration chain (0172 was applied over minimal stubs; WP-2's harness covers the chain);
- multi-container senders;
- real SES latency.

## 6. Wiring and settings for the coordinator (`service.ts`, sender role, when `COMM_SERVICE_ENABLED=true`)

```ts
const limits = loadLimiterSettings(env);             // limits/settings.ts
const targets = loadLatencyTargets(env);
const account = sesSettings.expectedAccountId;       // COMM_SES_EXPECTED_ACCOUNT_ID (WP-7)
const scope = { provider: "SES" as const, account, region: config.awsRegion };

const limiterRedis = createLimiterRedis(redisUrl, `${config.spec.heartbeatName}-limits`);   // fail-fast client
const store = new RedisLimiterStore(limiterRedis, { prefix: limits.redisKeyPrefix, account, region: scope.region });
const alerts = createAlertEmitter({ sink: logAlertSink(log) /* later: the CRM/A03 sink */, store, settings: limits, log });
const quota = createQuotaMonitor({
  source: { read: async () => {
    const r = await ses.accountStatus();                 // WP-7 SesAdapter
    if (!r.ok || r.status.maxSendRate == null || r.status.max24HourSend == null) throw new Error("GETACCOUNT_FAILED");
    return { maxSendRate: r.status.maxSendRate, max24HourSend: r.status.max24HourSend,
             sentLast24Hours: r.status.sentLast24Hours, sendingEnabled: r.status.sendingEnabled };
  } },
  store, settings: limits, alerts, log,
});
const attempts = createPgAttemptStore(pool);
const limiter = createRateLimiter({ store, quota, rebuild: createAttemptUsageSource(pool, scope), alerts, settings: limits, log });
await limiter.start();                                   // persisted quota, GetAccount, rebuild if Redis was emptied

const bull = createBullConnection(redisUrl, `${config.spec.heartbeatName}-queues`);         // maxRetriesPerRequest: null
const reporter = createOutcomeReporter({ crm, pending: new RedisPendingReports(bull, `${queuePrefix}:reports:pending`), log });
const sender: DispatchSender = { async send(req) {        // adapt WP-7 SesSendResult
  if (req.workload !== "auth" && req.workload !== "transactional") return { outcome: "REJECTED", errorCode: "WORKLOAD_NOT_SENDABLE", networkCallMade: false };
  const r = await ses.send({ scope: req.scope, category: req.category, workload: req.workload, intentRef: req.intentRef,
    attemptId: req.attemptId, to: req.to, subject: req.subject, text: req.text, html: req.html,
    from: req.from, replyTo: req.replyTo, configurationSet: req.configurationSet });
  return r.outcome === "ACCEPTED"
    ? { outcome: "ACCEPTED", providerMessageId: r.providerMessageId, networkCallMade: true }
    : { outcome: r.outcome, errorCode: r.errorCode, retryAfterSeconds: r.retryAfterSeconds, networkCallMade: r.networkCallMade };
} };
const runtime = createDispatchRuntime({
  connection: bull, queuePrefix, workloads: config.sender.dispatchWorkloads,
  pipeline: { crm, sender, attempts, limiter, reporter, provider: scope, log, metrics: new MemoryMetrics(), alerts, targets },
  limiter, reporter, attempts, log, shutdown,
});
await runtime.start();                                   // registers its own stop-intake (tracked) and queue close
shutdown.onStopIntake("limiter", () => limiter.stop());
shutdown.onClose("bull", () => bull.quit());
shutdown.onClose("limiter-redis", () => void limiterRedis.disconnect());
```

**Other wiring:**
- **`crm`**: WP-3's signed client implementing `CrmOperations`.
  - Map 4xx to `new CrmOperationError(code, { retryable: false })`, and 5xx or network errors to `retryable: true`.
  - Validate responses with the contract schemas (`ClaimResponse` and the others).
- **Heartbeat:** pass `await runtime.queueAgesMs()` into `comm.service_heartbeat."queueAgesMs"`.
- **Readiness (suggested):**
  - a `quota` check that fails while `limiter.status().quotaAgeMs === null` and sending is enabled (P1-2.8 "readiness fails if never read");
  - a `limiter` check that reports `mode: local` as degraded.
- **Events role:** registers no dispatch runtime. Only the sender claims. All six queues exist whenever the runtime is created; `events` and `provisioning` receive no WP-6 jobs.

**New settings** for `deploy/vps/communications.env.example` (all optional; defaults are the proposed values):

| Setting | Default |
|---|---|
| `COMM_AUTH_RESERVED_RATE` | 1 |
| `COMM_AUTH_RESERVED_RATE_FRACTION` | 0.2 |
| `COMM_AUTH_RESERVED_DAILY_FRACTION` | 0.1 |
| `COMM_RATE_BUCKET_SECONDS` | 1 |
| `COMM_AUTH_PRIORITY_HOLD_MS` | 250 |
| `COMM_QUOTA_REFRESH_MS` | 300000 |
| `COMM_QUOTA_STALE_AFTER_MS` | 900000 |
| `COMM_QUOTA_STALE_FACTOR` | 0.5 |
| `COMM_QUOTA_STALE_ALERT_AFTER_MS` | 3600000 |
| `COMM_REDIS_DOWN_AUTH_RATE` | 1 |
| `COMM_QUOTA_ALERT_THRESHOLDS` | 70,85,95 |
| `COMM_QUOTA_ALERT_CLEAR_MARGIN` | 5 |
| `COMM_ALERT_REPEAT_WINDOW_MS` | 3600000 |
| `COMM_LIMITS_KEY_PREFIX` | comm:limits |
| `COMM_TARGET_AUTH_QUEUE_WAIT_P95_MS` | 2000 |
| `COMM_TARGET_AUTH_QUEUE_WAIT_P99_MS` | 5000 |
| `COMM_TARGET_AUTH_QUEUE_WAIT_SATURATED_P95_MS` | 5000 |
| `COMM_TARGET_AUTH_PROCESSING_P95_MS` | 500 |
| `COMM_TARGET_SES_ACCEPTANCE_P95_MS` | 1500 |
| `COMM_SES_ACCEPTANCE_ALERT_MS` | 3000 |
| `COMM_TARGET_AUTH_END_TO_END_P95_MS` | 5000 |
| `COMM_TARGET_AUTH_END_TO_END_SATURATED_P95_MS` | 10000 |

**Suggested additional settings** for the coordinator to add in `config.ts`; today they are options of `createDispatchRuntime`:
- `COMM_QUEUE_PREFIX` (default `comm`);
- per-workload worker concurrency (defaults: auth 4, interactive 2, transactional 4, campaign 2);
- batch size;
- maximum backlog;
- idle poll interval (auth 250 ms).

The loaders read through `env[name]` like `ses/settings.ts` does, so `env:check` will not flag these settings until they are documented. Please add them to the example file when wiring.

**Comm Redis footprint:** the usage hash has at most about 1,440 minute fields (plus `total` and `oldest`). Buckets and quota are a few keys each. Job counts are capped by the backlog limits (25 or 50 per workload). This fits the 128 MB `noeviction` cap.

## 7. Open questions

1. **Owner confirmation:**
   - the proposed latency targets and quota behaviour;
   - the new **auth priority hold** (250 ms), which makes borrowing effective under saturation;
   - whether the performance numbers in §4 are acceptable as simulation evidence.
2. **Burst bound:**
   - With a 1-second bucket, a sliding second can see up to about 2 × the rate. Measured: 17–24 sends against a 14/s quota. The long-run average stays at or below the rate.
   - SES is understood to tolerate short bursts, and a throttled send comes back from the adapter as TRANSIENT, which the CRM retries later.
   - Setting `COMM_RATE_BUCKET_SECONDS=0.2` makes the rate smoother at a small latency cost for bursts. Which should be the default?
3. **Alert delivery to the CRM** (A03):
   - A03 v1 accepts only `USAGE_LIMIT`/`MODULE_TRIAL`, so a new source kind is needed (proposed: `COMM_SERVICE`, with `dedupeKey` = code[:threshold]).
   - The service needs a path to deliver alerts. Recommendation: a `comm.service_alert` table (needs a migration and a grant) that a CRM job reads into the A03 outbox. This works even when CRM HTTP is down. The alternative is a signed `alert` operation (WP-3/WP-5).
   - Until then, `logAlertSink` writes error, warning or info logs.
4. **A claim `release` operation:** a claim the limiter blocks currently waits for its 5-min lease to expire. A release operation would return it to `QUEUED` at once. Is it worth adding to the WP-5 contract?
5. **TENANT-scope attempts (P2):** `comm.attempt` needs `tenantId` for TENANT rows, but the claim carries only an opaque `intentRef`. WP-6 skips TENANT claims (`TENANT_SCOPE_UNSUPPORTED`). The contract needs a decision before P2.
6. **Rebuild query cost:** `comm.attempt` has no index on (`providerAccount`, `providerRegion`, `startedAt`). This is fine in P1 volumes; a later migration should add the index.
7. **Multiple sender containers:** the limiter uses the caller's clock inside Lua, and the Redis-down fallback is per process (1/s per container). If senders are ever scaled out, use Redis `TIME` in the scripts and divide the local budget among containers.
8. **Residual of rebuild-after-flush:**
   - A send acquired a few ms before a flush, whose attempt row was not yet inserted, may be missed by the rebuild.
   - The minute-level over-count and the next `SentLast24Hours` top-up (within 5 min) cover this.
9. **Recipient data in the comm Redis:** job data includes the recipient address (platform claims carry no content). P2 tenant claims would carry rendered content into Redis; review that with P2.
10. **Intent → claim in production:** the CRM must measure this (intent `createdAt` → claim time, WP-5). The service can only see claim → job → SES.

**Shared records:** LEDGER, HANDOFF and TRACEABILITY were not edited, because this work package was limited to new files. Suggested LEDGER line: "WP-6 implemented locally, then tested locally (dispatcher, six BullMQ workloads, Lua limiter with auth reserve and rolling 24 h counter, rebuild from comm.attempt, alerts; 64 hermetic + 22 Redis/PG tests, full suite 5,600 passing; simulation shows auth processing p95 about 100 ms under saturation); not wired, committed or deployed; see reports/WP-6-REPORT.md."
