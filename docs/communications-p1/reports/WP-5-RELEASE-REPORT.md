# Communications P1: WP-5 claim `release` operation: report

**Date:** 13 December 2026. **Why:** a claim blocked by the sender's limiter, or by draining, *before any attempt row exists* had to wait out its 5-minute lease. That breaks the accepted latency target for sign-in email (reach SES within 5 s normally, 10 s when busy). `release` hands the claim back so the message is re-queued promptly, without spending its attempt budget.

**State:** implemented locally and tested locally, including on a disposable PostgreSQL 16.14 cluster that was removed afterwards. It is **not** reviewed, committed, normal-dev-applied, deployed or production-activated.
- No git writes, no npm install, no AWS, VPS or Docker.
- No migration.
- `apps/unnatividya` and the files reserved for other agents were not touched.
- Review finding **M-10** (`P1-CRM-REVIEW.md`) is addressed: see §2, rule 4.

## 1. Files

**New:**

| File | Purpose |
|---|---|
| `src/app/api/internal/communications/release/route.ts` | `POST /api/internal/communications/release`: `commInternalRoute(ReleaseRequest)` + `commOperationReply(releaseCommClaim)` |
| `tests/comm-release.test.ts` | 13 CRM unit tests: the contract, the delays, and the operation against a scripted owner connection |

**Modified:**

| File | Change |
|---|---|
| `packages/communication-contracts/src/envelopes.ts` | `COMM_RELEASE_REASONS`, a strict `ReleaseRequest {contractVersion, claimId, generation, reason}`, a strict `ReleaseResponse {contractVersion, released, status}`, and the types |
| `packages/communication-contracts/src/errors.ts` | New code `ATTEMPT_RECORDED` |
| `src/lib/server/comm-claims.ts` | `releaseCommClaim` (reuses the private `withFencedRow`); header comment |
| `src/lib/server/comm-operation-support.ts` | `ATTEMPT_RECORDED` → 409; `commReleaseDelayMs`, `COMM_RELEASE_AUTH_MAX_MS = 2000` |
| `src/lib/server/comm-rows.ts` | `RowPatch.clearClaim` (`"claimId" = null`; ignored together with `claim`) |
| `apps/communications/src/dispatch/types.ts` | `CrmOperations.releaseClaim` |
| `apps/communications/src/crm-client/operations.ts` | `releaseClaim` → signed `release` call, reply checked against `ReleaseResponse` |
| `apps/communications/src/dispatch/pipeline.ts` | `skipAndRelease`, `releaseReasonForBlock`, and an `attemptStarted` guard; header comment |
| `tests/comm-internal-operation-routes.test.ts` | Release route cases; release added to the dark-by-default list |
| `tests/communications-service/dispatch/pipeline.test.ts` | New describe block "claim release" (6 tests) |
| `tests/communications-service/dispatch/fakes.ts` | `FakeCrm.releaseClaim`, which follows the CRM rules |
| `tests/communications-service/dispatch-wiring.test.ts` | Release envelope and refusal through the real signed client |
| `tests/communications-service/dispatch/attempts-pg.test.ts`, `claim-loop-reporter.test.ts` | `releaseClaim` stub added to the inline `CrmOperations` objects (needed for type checking only) |
| `scripts/lib/comm-operations-check.ts` | 6 native release scenarios per mode |

## 2. Contract and CRM behaviour

### Request reasons

The reasons are taken from where `pipeline.ts` actually stops before writing an attempt row:

| Reason | Dispatcher stop |
|---|---|
| `RATE_LIMITED` | `RATE_WAIT_PAST_LEASE` |
| `QUOTA_PAUSED` | limiter `blocked QUOTA_EXHAUSTED` |
| `SENDER_PAUSED` | limiter `blocked NO_SAFE_CAPACITY` (quota unknown, sending disabled, zero rate) |
| `NOT_READY` | limiter `blocked REDIS_UNAVAILABLE` or `REBUILD_PENDING` (shown as `REBUILD_REQUIRED` in the WP-6 report) |
| `DRAINING` | draining, both at the pre-check and inside the limiter wait |

The request is strict: an unknown field (for example `tenantId` or a delay override) or an unknown reason gives a 400 before the operation runs. Tenant and actor always come from the row.

### `releaseCommClaim`, in order

Everything runs in one row-level transaction: the owner transaction for platform rows, the exact-tenant worker transaction for tenant rows. The row is locked `for no key update` by claim id with `status = 'SENDING'`, through the shared `withFencedRow`.

1. **Fence.** `checkCommClaimFence` runs against the database clock read under the lock. A failure returns `CLAIM_NOT_FOUND`, `CLAIM_SUPERSEDED` or `CLAIM_EXPIRED`.
2. **Earlier generation's open attempt.** This is the existing rule for every fenced operation: the row becomes `UNKNOWN_ACCEPTANCE` and the release is refused with `UNKNOWN_ACCEPTANCE_OPEN`.
3. **Any attempt for this claim generation.** The release is refused and **nothing changes**:
   - an open attempt gives `UNKNOWN_ACCEPTANCE_OPEN`;
   - an attempt with a recorded result gives **`ATTEMPT_RECORDED`** (new). The service should report the outcome instead.
4. **M-10: payload already handed out.** A platform claim with `payloadConsumedAt` set is refused with `PAYLOAD_CONSUMED`. The lease is kept and nothing changes. A buggy or duplicated sender can't release and then let a later claim fetch a second plaintext copy. This check comes before the expiry check, so an expired, payload-consumed row is left to the expiry job.
5. **Expired message.** It is closed instead: `EXPIRED`, payload cleared, and the answer is `{released: false, status: "EXPIRED"}`.
6. **Otherwise the claim is released:**
   - `status = QUEUED`;
   - `claimId` and `leaseExpiresAt` set to null;
   - `attempts = greatest(0, attempts - 1)`, so the attempt the claim counted is given back and **the budget is not spent**;
   - `claimGeneration` is kept, and the next claim adds 1;
   - `errorCode` / `error` = `RELEASED_<REASON>`;
   - `nextAttemptAt` = database now + `commReleaseDelayMs(reason, category)`;
   - the sealed payload is kept.

   The write is the existing compare-and-swap `writeRow`.

**Tenant claims** are refused with `TENANT_DISPATCH_DISABLED` unless `COMM_TENANT_DISPATCH_ENABLED` is on, the same as the other operations.

### Delays

| Reason | Authentication (capped at 2 s) | Other |
|---|---|---|
| `DRAINING` | 0 | 0 |
| `RATE_LIMITED` | 1 s | 5 s |
| `NOT_READY` | 1 s | 5 s |
| `SENDER_PAUSED` | 2 s | 30 s |
| `QUOTA_PAUSED` | 2 s | 60 s |

### Answers and refusals

- Success is `{contractVersion: 1, released, status}`.
- Every refusal is a 409 with `{error: code}` only.
- A second release of the same claim gets `CLAIM_NOT_FOUND`, because the claim id was cleared. Two concurrent releases release exactly once.

## 3. Service behaviour (`pipeline.ts`)

- `skipAndRelease` is called at the three pre-attempt stops listed in §2: draining at step 1, draining inside the limiter loop, a limiter `blocked`, and a wait past the lease.
- It logs `dispatch_released` (reason, released, status) or `dispatch_release_failed` (code only), and counts `claim_released`, `claim_release_closed` or `claim_release_failed`.
- **Best effort:** any failure is logged and the job still ends `SKIPPED` with the same reason as before. The lease then re-queues the message.
- **Never after an attempt row:** `attemptStarted` is set *before* `insertAttempt` is called, because an insert error may still have committed. `skipAndRelease` returns without calling the CRM once it is set. The CRM refuses independently (§2, rules 3 and 4).
- **Not released, deliberately:**
  - `LEASE_OR_EXPIRY`;
  - `INELIGIBLE` (the CRM already settled it);
  - `ELIGIBILITY_UNAVAILABLE`, `ATTEMPT_LOOKUP_FAILED`, `PAYLOAD_UNAVAILABLE`, `NO_CONTENT`;
  - `TENANT_SCOPE_UNSUPPORTED`;
  - `ATTEMPT_INSERT_FAILED`, `OPEN_ATTEMPT` and everything after step 6.

## 4. Results (exact)

Node from `/Users/arjunh/.npm/_npx/17533ff5f2b7389f/node_modules/node/bin`. Final run after the M-10 change:

| Check | Result |
|---|---|
| `npx tsc --noEmit -p .` | exit 0. The first run found 7 errors, all missing `releaseClaim` in inline test fakes; fixed |
| `npm run typecheck:comm` | exit 0 |
| eslint on the 17 changed files | exit 0 |
| `npm run lint:crm` | exit 0, no output beyond the command |
| `npm run test:comm` | exit 0: 38 files passed, 5 skipped; 462 tests passed, 31 skipped. The skipped files are the env-gated live Redis/PostgreSQL suites, as before |
| CRM vitest (`comm-release`, `comm-internal-operation-routes`, `comm-wp5-operations`, `communication-contracts`, `comm-internal-route`, `comm-internal-roundtrip`, `comm-domain-internal-routes`, `comm-message-state`, `log-redaction-guard`) | 9 files, 118/118 pass |

**Native check** (`scripts/comm-operations-check.ts --run`):
- **Setup:** a disposable PG16.14 under `scratchpad/release-pg`, `127.0.0.1` only, `unix_socket_directories=''`, SCRAM. Ports 55500 for the first run and 55501 for the M-10 run.
- **Database URLs:** `LOCAL_POSTGRES_ADMIN_URL`, `DATABASE_URL` and `DIRECT_DATABASE_URL` were all set explicitly to the cluster and asserted (`127.0.0.1:5550x`) before the run.
- **Migration:** the runner migrates its generated database with `BASE_SCHEMA_SQL_PATH=db-bootstrap/base-schema.sql node scripts/db-migrate-local.js`, with both URLs passed explicitly.
- **Result:** exit 0, **"PASS: comm operations check, 44 scenarios across both runtime modes"** (22 with `ENFORCE_TENANT_RLS=false`, 22 with `true`). That is the 16 existing scenarios plus 6 new release scenarios per mode:
  1. Released to QUEUED, claim and lease cleared, attempts 1 → 0, generation kept, `RELEASED_RATE_LIMITED`. `nextAttemptAt − updatedAt` is in (500, 1000] ms (database clock). The payload is kept. The message is not due inside the delay, then is reclaimed as generation 2 with attempts 1 and its payload fetchable. A second release gets `CLAIM_NOT_FOUND` and changes nothing. An old claim id gets `CLAIM_NOT_FOUND`, a wrong generation `CLAIM_SUPERSEDED`, an expired lease `CLAIM_EXPIRED`, and none of them change the row.
  2. An open attempt gives `UNKNOWN_ACCEPTANCE_OPEN` and a recorded attempt gives `ATTEMPT_RECORDED`, with the row unchanged both times. The recorded TRANSIENT then goes through the outcome operation normally.
  3. **M-10:** after a payload fetch, a release gets `PAYLOAD_CONSUMED` for both reasons tried, the row is byte-for-byte unchanged with the lease kept, a payload re-fetch is still `PAYLOAD_CONSUMED`, and nothing is claimable.
  4. Seven claim/release rounds (more than `COMM_MAX_ATTEMPTS` = 5) leave attempts at 0, never `ATTEMPTS_EXHAUSTED`. Two concurrent releases: one releases, the other gets `CLAIM_NOT_FOUND`.
  5. An expired message gives `{released: false, status: "EXPIRED"}` with the payload cleared.
  6. A tenant COMM_SERVICE fixture row: with the flag off, `TENANT_DISPATCH_DISABLED` and the row unchanged; with it on, released under the exact-tenant transaction (attempts 0, `RELEASED_SENDER_PAUSED`).

**Cleanup:** the cluster was stopped and removed both times, and the ports are free. The dev database was never used.

**Mutation proofs.** Each file was restored and confirmed identical with `cmp`.

| Mutation | Unit result | Native result |
|---|---|---|
| Drop the this-generation attempt check | 2 failed | failed: "refused once an attempt exists" |
| Drop `releaseAttempt` (budget spent) | 1 failed | failed: "re-queued … budget unchanged" |
| Drop the M-10 `payloadConsumedAt` guard | failed | failed: "refused once the claim fetched its sealed payload" |
| Release after `ATTEMPT_INSERT_FAILED` (service) | `pipeline.test` 1 failed ("never releases once an attempt row was written…") | n/a |

**Logs:** `release-*.log` in the session scratchpad.

## 5. Not run

- **Full `npx vitest run`.** Only the related CRM files and `test:comm` were run.
- **The P0 isolation harness** (`scripts/communications-p0-isolation-check.ts`). It does not import the operations check, so the new scenarios are not part of it.
- **The 5 env-gated `test:comm` suites** (live Redis/PostgreSQL), including `attempts-pg` and `claim-loop-reporter` with their new stubs. The stubs are only type-checked, and the release path is not reached there.
- **`env:check`.** No new settings.
- **Load, latency or end-to-end tests** against a real sender. **The 5 s / 10 s sign-in target is not measured here.**
- **Shared records** (HANDOFF, LEDGER, TRACEABILITY, PROGRESS) were not updated, because they are off-limits for this task. The coordinator should record this slice.

## 6. Open questions

1. **Database-level race (low, by contract).** The service's `comm.attempt` insert takes FOR KEY SHARE through its foreign key, which is compatible with `for no key update`. So an insert committed concurrently with a release is not blocked by the lock. It is safe only because the same job never inserts an attempt after releasing (`attemptStarted`), and BullMQ runs a claim once.
   - Fully closing it needs a trigger on `comm.attempt` that checks the claim is current, which means a migration. Not done.
   - If it ever happened, the next claim's open-attempt rule turns an open attempt into UNKNOWN_ACCEPTANCE, and an ACCEPTED result becomes SENT.
2. **Pre-existing gap (not caused by release).** Claim, eligibility and payload catch an earlier generation's *open* attempt, and claim catches ACCEPTED. They do not catch a *closed* earlier-generation attempt whose recorded outcome is `UNKNOWN_ACCEPTANCE`. That happens when a stalled generation-G worker records it after a reclaim. Generation G+1 could then send again.
   - Release does not widen this: it refuses whenever generation G has any attempt.
   - Suggested fix: treat a recorded `UNKNOWN_ACCEPTANCE` from any generation like an open one in `settleBeforeClaim` and `withFencedRow`.
3. **Second release gets `CLAIM_NOT_FOUND`, not an idempotent `released: false`.** This follows from clearing `claimId`, as the task asked. Keeping the claim id on the QUEUED row would allow an idempotent answer if a sender ever retries a lost reply. Today it does not retry: release is best effort.
4. **Delay values (§2) are proposals.** Authentication is capped at 2 s. Non-authentication waits up to 60 s on `QUOTA_PAUSED`.
   - A claim/release loop is bounded by the claim loop's `admissible()` gate, which stops claiming while a class is blocked.
   - `DRAINING` uses 0 s, on the assumption that a draining sender has stopped its claim loops.
   - Please confirm, or ask for settings.
5. **`ATTEMPT_RECORDED` is a new contract code.** The alternative was to reuse `UNKNOWN_ACCEPTANCE_OPEN` for a closed attempt, which would be misleading. The sender's client recognises it through `isCommErrorCode`, so no service change is needed.
6. **M-10 limit.** The guard covers only the current claim. Payload hand-out after a lease expiry is still the G2 "once per claim" rule (a new claim resets `payloadConsumedAt`), and this task did not change it.
