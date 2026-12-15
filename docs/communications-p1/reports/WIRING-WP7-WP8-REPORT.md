# Wiring report: WP-7 (SES adapter), WP-8 (SQS intake) and WP-6 (dispatcher + limiter) into the communications service

**Date:** 13 December 2026. **State:** implemented locally and tested locally (hermetic suite, plus Redis/PG suites on a throwaway Redis and a disposable PG16, both removed afterwards). Not reviewed, committed, deployed, or run against AWS or a real CRM. Everything stays dark by default.

- No AWS call, no git write, no npm install, nothing on the VPS or in production, and nothing in `apps/unnatividya`.
- The normal dev database was never used.
- Not edited (as instructed): `scripts/worker.ts`, `src/lib/server/job-registry.ts`, `comm-claims*`, `comm-outcomes*`, `comm-intents*`, WP-5 routes, `dispatch/**`, `limits/**`, `provisioning/**`, migrations, `packages/communication-contracts/src/errors.ts`, `deploy/vps/.env.example`, LEDGER and HANDOFF.

## 1. Files

**New**

| File | What it does |
|---|---|
| `packages/communication-contracts/src/recipient-hash.ts` | The single `normalizeEmailAddress`, `recipientHash` and `sha256Hex`, used by both the service and the CRM |
| `apps/communications/src/events/pg-inbox-writer.ts` | The pg `InboxWriter` for `comm.provider_event_inbox` |
| `apps/communications/src/crm-client/operations.ts` | `CrmOperations` built on the WP-3 signed client. The client's own result type is unchanged |
| `apps/communications/src/sender-dispatch.ts` | The WP-6 stack for the sender: `createSesDispatchSender`, `createSesQuotaSource`, `dispatchBlocker`, and `createSenderDispatch` (limiter, quota monitor, attempt store, BullMQ, reporter, runtime, `quota`/`limiter` readiness, and a durable heartbeat that includes queue ages) |
| `tests/communications-service/events/pg-inbox-writer.test.ts` | 6 hermetic tests |
| `tests/communications-service/events/pg-inbox-writer-native.test.ts` | 8 tests on PG16 as `comm_service` |
| `tests/communications-service/dispatch-wiring.test.ts` | 8 hermetic tests |
| `tests/communications-service/dispatch-service-e2e.test.ts` | 1 service-level test on Redis + PG16 |
| `tests/comm-ses-hold-codes.test.ts` | 1 test: every SES hold code is in the CRM's `COMM_HOLD_ERROR_CODES` |

**Changed**

| File | Change |
|---|---|
| `apps/communications/src/config.ts` | See §2 |
| `apps/communications/src/service.ts` | See §3 |
| `apps/communications/src/heartbeat.ts` | `+createDbHeartbeat`, a throttled upsert of `comm.service_heartbeat` |
| `apps/communications/src/ses/errors.ts` | Taxonomy changes, see §5 |
| `apps/communications/src/ses/adapter.ts` | One condition now includes `ACCOUNT_PAUSED` |
| `apps/communications/src/events/normalize.ts` | The hash helpers are re-exported from the contracts package |
| `src/lib/server/comm-suppression.ts` | `normalizeRecipientForHash` delegates to the contracts function |
| `deploy/vps/docker-compose.yml` | New `comm-egress` network, see §6 |
| `deploy/vps/communications.env.example` | See §2 |
| Tests | `config.test.ts`, `service.test.ts`, `compose-config.test.ts`, `ses/{errors,adapter,sdk-smoke}.test.ts`, `tests/comm-projection.test.ts` (adds a check that both sides use the same function object) |
| Docs | `p1-5-aws-runbook.md` (Step 7 items 1 and 3, Step 8 signing-key rotation), `docs/runbooks/SECRET_KEYS.md` (signing-key row and switch bullet), `p1-3-ses-adapter-events.md` (taxonomy as implemented), `reports/WP-7-REPORT.md` (a note that the taxonomy changed) |

## 2. Settings

**`COMM_SES_SEND_MODE`**
- Now accepts `off | simulator | allowlist | live`.
- The default is **`off`**; it used to be `simulator`.
- The sender parses SES settings only through WP-7's `loadSesSettings`. The duplicate parsing in `config.ts` is removed.
- `SenderSettings` now carries `ses: SesSettings`, `limits`, `latencyTargets` and `queuePrefix`.

**Documented in `communications.env.example`, with production values:**

| Group | Settings |
|---|---|
| 11 `COMM_SES_*` | `COMM_SES_LIVE_CONFIRM` (empty)<br>`COMM_SES_TENANT_NAME=unnatify-platform`<br>`COMM_SES_CONFIGURATION_SET_AUTH/_SYSTEM/_TEST=unnatify-prod-platform-auth/-system/-test`<br>`COMM_SES_FROM_AUTH=no-reply@auth.unnatify.com`<br>`COMM_SES_FROM_SYSTEM=notifications@notify.unnatify.com`<br>`COMM_SES_FROM_NAME=Unnatify`<br>`COMM_SES_REPLY_TO` (empty)<br>`COMM_SES_EXPECTED_ACCOUNT_ID=433464105528`<br>`COMM_SES_ENDPOINT` (commented out; refused in production)<br>`COMM_SES_SEND_MODE=off` (comment rewritten) |
| 3 events settings | `COMM_SES_EVENTS_TOPIC_ARN=arn:aws:sns:ap-south-1:433464105528:unnatify-ses-events`<br>`COMM_SES_EVENTS_QUEUE_URL=https://sqs.ap-south-1.amazonaws.com/433464105528/unnatify-ses-events-queue`<br>`COMM_SQS_ENDPOINT` (commented out; refused in production) |
| 22 WP-6 settings | Commented out, with the report's defaults, all marked **PROPOSED, awaiting owner confirmation**. `COMM_RATE_BUCKET_SECONDS=1` and `COMM_AUTH_PRIORITY_HOLD_MS=250` follow the coordinator's ruling |
| 1 more | `COMM_QUEUE_PREFIX=comm` |

**When the events settings are read:** only for the events role, and only when `COMM_EVENTS_ENABLED=true`. A dark deploy needs none of them.

**`env:check`:** the WP-6 loaders read `env[name]`, which `env:check` cannot see. A test now checks that all 23 names are listed in the example file.

## 3. `service.ts`

**Sender role:**
- Builds `createSesSdkClients` from `createAwsCredentials("sender")`, then `createSesAdapter`, then the `ses` readiness check, and logs `ses_configured` with `describeSesSettings`. No AWS call at boot.
- `RunningService.ses` exposes `{ settings, adapter }`.

**Dispatcher (WP-6, sender only):**
- Starts only when **all** of these hold (`dispatchBlocker`):
  - `COMM_SERVICE_ENABLED=true`;
  - send mode is not `off`;
  - `COMM_DISPATCH_WORKLOADS` is not empty;
  - an expected account is set;
  - DB, Redis and signing-key files are usable.
- Otherwise it logs `dispatch_not_started` with a code, and messages wait in SQL. So in mode `off` nothing is claimed, no attempt row is written, and GetAccount is not called.
- When it starts:
  - limiter: `createLimiterRedis` → `RedisLimiterStore` → `createAlertEmitter(logAlertSink)` (alerts are logs only, per ruling) → `createQuotaMonitor` (wrapping `ses.accountStatus()`) → `createRateLimiter`;
  - dispatch: `createPgAttemptStore` (as `comm_service`) → `createBullConnection` → `RedisPendingReports` reporter → the SES `DispatchSender` adapter → `createDispatchRuntime`.
- Start runs in the background (not awaited): `limiter.start()` and then `runtime.start()`.
- Readiness adds `quota`, `limiter` (local mode is reported as degraded) and `dispatch` (`DISPATCH_STARTING` / `DISPATCH_START_FAILED`).
- Heartbeat: every 15 s, `runtime.queueAgesMs()` is written to `comm.service_heartbeat."queueAgesMs"`.
- Close order: dispatch queues, then limiter Redis, then the bull connection, then Redis, then the DB.
- The events container never builds a dispatcher (tested).

**Events role (WP-8):**
- The intake starts only when `COMM_SERVICE_ENABLED=true`, `COMM_EVENTS_ENABLED=true` and a usable `comm_database_url` are all present. Otherwise:
  - with the master switch off, it logs `events_intake_not_started` with `COMM_SERVICE_DISABLED`;
  - with no DB file, it logs that and readiness reports `events_intake: EVENTS_INTAKE_NOT_STARTED`.
- What it builds:
  - an SQS client from `createAwsCredentials("events")`;
  - an HTTPS certificate cache pinned to `sns.<region>.amazonaws.com`;
  - the pg `InboxWriter`.
- `onPoll` feeds the readiness check `events_intake` (stale after 60 s, or failed if the last receive failed) and a durable heartbeat upsert (throttled to 15 s).
- Shutdown: `onStopIntake("sqs-intake", stop)`, and the batch goes through `shutdown.track`, so the 20 s events drain applies.
- Test seams: `deps.events` (sqs / inbox / fetchCertificate) and `deps.dispatch` (runtime tuning).

## 4. pg InboxWriter: evidence

**Implementation:**
- One transaction per call: `begin`, then one multi-row `insert into comm.provider_event_inbox (...) values ... on conflict do nothing returning id`, then `commit`.
- No conflict target, so both unique keys dedupe.
- inserted = rows returned; duplicates = the rest.
- It resolves only after commit. Any error rolls back and rejects, and a broken connection is destroyed.
- Calls with more than 500 rows are refused.
- It uses the service's own `comm_service` pool.

**Disposable PG16 setup** (127.0.0.1:55444; `--auth-local=trust --auth-host=scram-sha-256` with a password file; no Unix socket):
1. Migrated through **0172** by `db-migrate-local.js`, run in a tree copy holding only migrations ≤ 0172 (173 files).
2. `deploy/vps/sql/comm-service-role.sql` applied.
3. `comm_service` given LOGIN, a password and connection limit 10.
4. `comm-service-role-check.sql` → **READY**.

**Native test, 8/8 passed, connected as `comm_service`:**
- `system_user` = `scram-sha-256:comm_service`, over TCP; not a superuser; no `BYPASSRLS`.
- Insert of a 2-recipient bounce: `{inserted: 2, duplicates: 0}`. Another session sees the rows (committed). The trigger stamped `dbRole=comm_service` and `recordedAt`.
- Duplicate by **transport key** (same key, new fingerprint and id): `{0, 1}`.
- Duplicate by **fingerprint** (same SES event, new SNS MessageId): `{0, 1}`.
- Mixed batch: `{1, 1}`.
- **Simulator rule:**
  - a simulator row is stored with `isSimulator=true`;
  - a row claiming `isSimulator=false` for a simulator domain fails with `23514 provider_event_simulator_check`;
  - the valid row in the same call is rolled back too;
  - the pool still works afterwards.
- **UPDATE, DELETE and TRUNCATE are all denied (`42501`)**, and the row is unchanged.
- End to end through the intake:
  - a message is deleted only after insert; its redelivery is deduped and deleted;
  - an insert failure leaves the message `retained / INBOX_INSERT_FAILED`.

**Mutation checks:**
- conflict target `(source,"transportKey")` → the fingerprint test fails;
- no `on conflict` → 4 tests fail.

## 5. Taxonomy changes (`ses/errors.ts`; tests updated)

1. **Configuration failure holds the message.** CONFIGURATION now reports **TRANSIENT** instead of REJECTED, with `retryable: true`, `retryAfterSeconds: 300`, `pauseSending: true` and the `SES_CONFIGURATION` alert. The adapter's pause latch still refuses later sends locally (`SES_SENDER_PAUSED`) until `resume()` or a restart.
2. **Modelled SES 5xx → UNKNOWN_ACCEPTANCE.** This covers `InternalServiceErrorException`, `InternalFailure` and `ServiceUnavailable(Exception)`, with code `SES_SERVICE_ERROR`, not retryable and no pause. Throttling stays RETRYABLE.
3. **Account-level pauses are held** (coordinator note): `AccountSuspendedException` and `SendingPausedException` are a new class **ACCOUNT_PAUSED**, reported as **TRANSIENT** with their own codes (`SES_ACCOUNT_SUSPENDED` / `SES_SENDING_PAUSED`), pause and the `SES_ACCOUNT_PAUSED` alert.

`tests/comm-ses-hold-codes.test.ts` proves that every CONFIGURATION or ACCOUNT_PAUSED code, and every hold the adapter decides itself, is in the CRM's `COMM_HOLD_ERROR_CODES`.

## 6. Compose

- New network **`comm-egress`**. It is not internal, and only `communications-sender` and `communications-events` are on it.
  - Sender: SES and STS.
  - Events: SQS and the SNS signing certificate.
- Both containers keep `data-pg` for Postgres, but AWS egress no longer depends on it. `comm-redis` is not on `comm-egress`.
- The `profiles: ["comm"]` opt-in is unchanged.
- Compose cannot restrict traffic by host or port 443. The code pins the hosts instead.
- `compose-config.test.ts` is updated, and it checks that only the two comm containers are on `comm-egress`.

## 7. Recipient hash

- Moved to `packages/communication-contracts/src/recipient-hash.ts`.
- The service re-exports it from `events/normalize.ts`, so existing imports keep working.
- The CRM's `normalizeRecipientForHash` calls it.
- The existing parity tests are kept, plus one new assertion that the service's export is the very same function object as the contracts'.

## 8. Still needed (not done here, by instruction)

**Registrations (after the owner's P0 commit):** in `job-registry.ts` and `scripts/worker.ts`, plus the job-registry test:
- `communications.projectProviderEvents` (realtime, recurring 5 s, not tenant-scoped; WP-9);
- `communications.purgeServiceNonces` (every 5 min, 1,000 rows; WP-3).

**Lines the coordinator needs to add to `deploy/vps/.env.example`.** `env:check` fails today on two settings, both read by other agents' uncommitted code:
- `COMM_UNMATCHED_QUARANTINE_AFTER` (`scripts/worker.ts`, default 24h);
- `PLATFORM_AUTH_EMAIL_ROUTE` (`src/lib/server/comm-platform-producer.ts`).

The communications half of `env:check` passes on its own (28 settings, checked in an isolated tree).

**`packages/communication-contracts/src/errors.ts`:** I need no lines added there.

**Operator alignment:** the CRM's platform sender settings (From addresses and configuration sets in the CRM env) must equal the service's `COMM_SES_*`. Otherwise the adapter refuses with `SES_FROM_NOT_APPROVED` / `SES_CONFIGURATION_SET_MISMATCH`.

**Not validated:**
- Docker or `docker compose config`;
- real AWS, a real CRM or WP-5 routes over HTTP;
- the `comm-redis` container (Redis 7, AOF, password);
- multiple sender containers.

## 9. Results (Node 24, exact)

| Check | Result |
|---|---|
| `npx tsc --noEmit -p .` | exit 0 |
| `npm run typecheck:comm` | exit 0 |
| `npm run test:comm` (hermetic) | 43 files: 38 passed, 5 skipped. **435 tests passed, 31 skipped**. Exit 0 |
| Service suites with Redis (127.0.0.1:6394) + PG16 (55444) + `COMM_INBOX_TEST_DATABASE_URL` | **41 files, 436 tests passed, 0 skipped**. Includes all WP-6 Redis/PG suites (Lua conformance, runtime FLUSHDB recovery, drain, attempts on 0172, usage rebuild, BullMQ performance), the 8 InboxWriter native tests and the service-level e2e |
| eslint on the changed files | exit 0 |
| `npm run lint:crm` | exit 0 |
| `npm run env:check` | **exit 1**, only on the two CRM settings listed in §8 (other agents' code). Communications part: pass, 28 settings |
| `npx vitest run` (full, hermetic, once) | **451 files passed, 6 skipped; 5,626 tests passed, 44 skipped**. Exit 0 |

**Service-level e2e** (`startService`, sender, real signed client against a fake CRM that verifies every signature and every request against the contract schemas):
- Pipeline order: claim → eligibility → (limiter: GetAccount at start, Redis usage total = 1) → payload → `comm.attempt` → STS identity, then exactly one SendEmail through the **real SDK** to a loopback stand-in → `comm.attempt_result` ACCEPTED with the provider id → outcome report.
- Readiness: `quota`, `limiter`, `dispatch`, `ses`, `crm_ping` and `db` all true.
- Heartbeat: the row has `queueAgesMs.auth`.
- Drain: `{drained: true, abandoned: 0}`.
- Mutation: an outcome report without `contractVersion` makes the test fail.

**Teardown:** PG16 and Redis were stopped, and their data folders, the migration tree and the password files were removed. Nothing listens on 55444 or 6394.
