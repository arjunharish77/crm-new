# Simulator acceptance script (p1-3 Task P1-3.6; runbook Phase H; gap G-1)

**Date:** 13 December 2026.

**State:**
- Implemented locally.
- Unit-tested.
- Native-tested on a disposable PostgreSQL 16 cluster, which was removed afterwards.

**Not yet:** committed, deployed or run against AWS. Nothing was sent.

## Files

| File | What |
|---|---|
| `scripts/comm-simulator-acceptance.ts` | The CLI entry point. It loads the env files only when they exist, uses the CRM pool, and prints codes only on error. |
| `scripts/lib/comm-simulator-acceptance.ts` | All the logic: allowlist, argument parsing, refusals, preflight, intent creation, cleanup, observation, evaluation, timings and output. |
| `tests/comm-simulator-acceptance.test.ts` | 19 unit tests. |
| `tests/comm-simulator-acceptance-native.test.ts` | 4 native tests. They are skipped unless `COMM_SIM_ACCEPTANCE_TEST_DATABASE_URL` is set. |
| `docs/communications-p1/RELEASE_RUNBOOK.md` | A dated note under Phase H, and the G-1 row in the gap status table. |

No off-limits file was touched. The script imports these modules but doesn't change them:
- `createPlatformMessageIntent`, `choosePlatformRoute` and `isPlatformCanarySubject` from `comm-intents.ts`;
- the WP-9 suppression hashing;
- `readCommOperationSettings`;
- `renderPlatformTemplate`.

## Container and command

Run it in a **one-off CRM `worker` container**: `sudo $DC run --rm --no-deps worker node_modules/.bin/tsx scripts/comm-simulator-acceptance.ts …`. That container has everything the script needs:
- the CRM database login, on the owner path that platform tables need;
- the G5 secret keyring, which `createPlatformMessageIntent` uses to seal the SES payload;
- `APP_URL`, for the template's logo;
- the `COMM_PLATFORM_*` settings, which give the expected configuration set.

`run --rm --no-deps` leaves the running worker untouched; that worker keeps running the projection job. The web container would also work, but the worker image is the one the runbook already uses for `tsx` scripts. The exact commands are in the runbook note.

## Behaviour

**Refusals** (exit 2, nothing written). Each line is printed as `REFUSED <CODE>: hint`.
- The `--confirm simulator-only` flag is missing. It is required for a run and for `--cleanup`; a dry run doesn't need it.
- `--subject-user-id` is missing or invalid, or the user doesn't exist or is deleted.
- The subject is neither an active platform admin nor on `canaryUserIds`. This holds even under route `SES`.
- `choosePlatformRoute(subject)` is not `SES`. The script only reads the setting; the P1-4.7 console changes it.
- A simulator address has an active `PlatformEmailSuppression`. The intent would come out `SUPPRESSED`.
- The CRM `COMM_PLATFORM_*` settings are invalid.

**Recipients.** The five addresses form a hard-coded, frozen allowlist:
- `success@`, `bounce@`, `complaint@`, `suppressionlist@` and `ooto@` `simulator.amazonses.com`;
- every address is checked at load, and again before each insert, by exact match;
- there is no option that takes an address;
- `--scenarios` picks only from the five names.

WP-7's guard allows any address at that domain; the script narrows that to the five.

**Writes:**
- **Intents.** All of them are created in one transaction:
  - one per scenario, purpose `SYSTEM_SECURITY_NOTICE`, template `system.mfa_change` v1 (`BACKUP_CODES_REGENERATED`, no name);
  - expiry 30 minutes, key `sim:<runId>:<scenario>`, where `runId` = the database time plus 6 hex characters;
  - the route is read again inside the transaction;
  - any result that isn't `route SES`, `status QUEUED` and new rolls the whole transaction back.
- **Cleanup.** `--cleanup` sets `CANCELLED` on QUEUED rows, clears the sealed payload and lease, and sets `errorCode SIM_ACCEPTANCE_CLEANUP`. It touches only rows that match all of these:
  - status `QUEUED`;
  - the `sim:` key prefix;
  - route `SES`;
  - purpose `SYSTEM_SECURITY_NOTICE`;
  - a recipient on the allowlist.

**Polling.** Every 2 s, until every scenario has settled or the timeout passes (default 5 minutes, 5 s to 20 minutes). It reads these tables:
- `PlatformMessageIntent`;
- `comm.attempt` and `comm.attempt_result`;
- `comm.provider_event_inbox`, matched by the `crm_intent` tag or the provider message id, and joined with `CommunicationEventProjection`;
- `PlatformEmailSuppression` (these addresses' hashes, since the run started);
- `PlatformAuditLog` `PLATFORM_EMAIL_SUPPRESSION_ADDED` (rows for these intents).

**Expectations** (taken from what WP-9 actually does):
- Simulator events move the intent's own delivery state.
- Every projection row is `IGNORED_SIMULATOR`.
- **There are zero suppression rows and zero suppression audit rows.** `suppressionForEvent` returns null for simulator rows. The script asserts this and says so in its output.

| Scenario | Intent | Required events | Tolerated |
|---|---|---|---|
| success | SENT / DELIVERED | SEND, DELIVERY | DELIVERY_DELAY |
| bounce | SENT / BOUNCED | SEND, BOUNCE (PERMANENT) | DELIVERY_DELAY |
| complaint | SENT / COMPLAINED | SEND, DELIVERY, COMPLAINT | DELIVERY_DELAY |
| suppressionlist | SENT / BOUNCED | BOUNCE (PERMANENT) | SEND, DELIVERY_DELAY |
| ooto | SENT / DELIVERED | SEND, DELIVERY | DELIVERY_DELAY |

**Failure conditions.** A scenario fails on any of these:
- the route isn't SES;
- the intent is FAILED, SUPPRESSED, CANCELLED or EXPIRED;
- the intent is UNKNOWN_ACCEPTANCE, or an attempt result is UNKNOWN_ACCEPTANCE;
- an attempt was REJECTED;
- the attempt or event configuration set isn't the expected test set;
- an event has `isSimulator = false`;
- an event type is outside the list;
- the bounce type is wrong;
- a projection is `PROJECTED`, which means treated as real;
- a projection is QUARANTINED or FAILED for good (a quarantine that is still retrying, such as `UNMATCHED_RETRYING`, counts as pending);
- the delivery state is above what's expected;
- any suppression row or suppression audit row exists.

A scenario still pending at the deadline fails with `TIMEOUT` and the reasons it was waiting for.

**Output.** The plan and preflight lines, a status line each time something changes, then the table:
- **Columns:** scenario, status, delivery, events, projection, result, then the timings → claimed, → accepted, → first event, event → projection, and the accept target.
- **Timings** are measured from the intent's `createdAt`. "Claimed" is the first `comm.attempt.startedAt`: the claim itself stores no time, and the attempt row is written just before the SES call.
- **After the table:**
  - the failure reasons, as codes;
  - the timing legend and the latency targets;
  - the suppression check line;
  - an evidence block: intent id, SES message id, configuration set and inbox ids for each scenario;
  - `RESULT: PASS|FAIL (n/m …)`.
- **Exit codes:** 0 all pass, 1 any failure, 2 refused or usage error.
- **Content:** no payload, no email subject and no address other than the five simulator ones. The unit and native tests check this with an address regex and a check for the template's words.

**Latency.** The owner-accepted targets are: intent → SES accepted ≤ 5 s normally (`OK`) and ≤ 10 s when busy (`SLOW`); anything above is `OVER`. They are reported only. `--strict-latency` fails a scenario when intent → accepted is over 5 s (Phase H is idle) or event → projection is over 10 s.

## Verification

All commands were run with `PATH=/Users/arjunh/.npm/_npx/17533ff5f2b7389f/node_modules/node/bin:$PATH`. Logs are `sim-*.log` in the session scratchpad.

- **`npx tsc --noEmit -p .`:** 0 errors.
  - An earlier run showed 2 errors in my native test (a wrong field name, fixed).
  - It also showed 2 errors in another agent's in-progress `apps/communications/src/ses/adapter.ts`. They were gone on the final run.
- **eslint on the four new files:** clean.
- **`npm run lint:crm`:** exit 0.
- **`npx vitest run tests/comm-simulator-acceptance.test.ts tests/comm-simulator-acceptance-native.test.ts tests/comm-projection.test.ts`:** 3 files, 51 passed. That is 19 unit, 4 native, and the 28 existing projection unit tests as a regression check. The native suite also passed twice in a row on the same database.

**Native check:**
- **Cluster:** a PostgreSQL 16.14 cluster in the scratchpad `sim-pg`, with `unix_socket_directories=''`, listening on 127.0.0.1:55510, database `sim_acceptance`.
- **Migration:** run with `BASE_SCHEMA_SQL_PATH=db-bootstrap/base-schema.sql node scripts/db-migrate-local.js`, with `DATABASE_URL` and `DIRECT_DATABASE_URL` set explicitly and checked by a shell `case` before the run (177 migration files).
- **Guards:** the test refuses any database name not starting `sim_`, any host but loopback, and any port outside 55510–55519.
- **How the script runs:** as a child process (`tsx --tsconfig <repo>/tsconfig.json`), from an empty working directory so no `.env.local` can load, with a minimal explicit env.
- **The simulated service:** the test plays the communications service, using the real code where it exists:
  1. the real WP-5 `claimCommWork` (workload `transactional`);
  2. `comm.attempt` and `comm.attempt_result ACCEPTED` rows, written as the sender writes them;
  3. the real `reportCommOutcome`;
  4. inbox rows written as the event intake would, with `crm_*` tags and the claim's configuration set;
  5. the real `projectProviderEvents`.
- **Cases:**
  1. **Refusals and dry run.** Route SMTP → `ROUTE_NOT_SES`. No confirmation → `CONFIRM_REQUIRED`. Unknown subject → `SUBJECT_NOT_FOUND`. The dry run exits 0. The route is unchanged and no intent was written.
  2. **PASS.** All five scenarios pass and the run exits 0. The database shows the expected status and delivery for each scenario, 11 projection rows all `IGNORED_SIMULATOR`, sealed payloads cleared, and no suppression or audit rows. The output passes the address and content checks.
  3. **FAIL.** A regression stand-in suppresses the simulator bounce address, with its audit row. Result: success PASS, bounce `SUPPRESSION_CREATED, SUPPRESSION_AUDITED`, `RESULT: FAIL (1/2`, exit 1. The next dry run is then refused with `SIMULATOR_RECIPIENT_SUPPRESSED`. The suppression is revoked in a `finally` block.
  4. **Timeout and cleanup.** With no service running, `--timeout 5s` gives `TIMEOUT, AWAITING_ACCEPTANCE:QUEUED`, exit 1, and the "still QUEUED" hint. `--cleanup` without the confirmation exits 2. With it, the run's intent is cancelled (`SIM_ACCEPTANCE_CLEANUP`, payload cleared). An unrelated QUEUED intent with another key stays QUEUED, earlier SENT intents are untouched, and a second cleanup cancels 0.
- **Teardown:** the cluster was stopped with `pg_ctl` and its directory removed; port 55510 is free.

**Mutation checks** (source restored and confirmed byte-identical with `cmp` each time):
1. Disabling the suppression assertions → 2 unit and 3 native tests fail.
2. Loosening the allowlist to "any simulator-domain address" → the look-alike unit test fails.

The first mutation also showed that the native counts were global, so a second run on the same database failed. They are now scoped to the suite's start time, and the cleanup sits in `finally`.

The CLI output was also checked by hand against the disposable database: a dry run, a 5 s timeout run, and a cleanup.

## Findings for the coordinator and owner

1. **The configuration set in runbook H3 is wrong.** WP-5's claim sends every simulator recipient through `COMM_PLATFORM_CONFIGURATION_SET_TEST` (`unnatify-prod-platform-test`). The H3 table expects `unnatify-prod-platform-system`. The script expects the test set, read from the same CRM setting, and fails on a mismatch. The runbook note records the correction.
2. **H4 isn't covered by this script.** H4 (a real address refused with `PROVIDER_UNSUPPORTED`) would need a real address, which the hard rules forbid. The guard's refusal is proven by the WP-7 unit tests. Whether Phase H needs any separate evidence for H4 is a coordinator or owner decision.
3. **The `ooto` auto-reply leaves the event pipeline.** The brief asked for the ooto scenario. Per AWS, the simulator's out-of-office reply goes back to the sender mailbox, outside the SES event pipeline. If `COMM_PLATFORM_REPLY_TO` is set, it may land in that mailbox (expected to be `support@unnatify.com`). To skip it, use `--scenarios success,bounce,complaint,suppressionlist`. The runbook originally listed four scenarios.
4. **Two expectations are judgement calls.** `suppressionlist` requires only BOUNCE (PERMANENT), with SEND optional, because AWS doesn't document a SEND event before a suppression-list bounce. `complaint` requires DELIVERY, as the runbook H3 table says. If the real account behaves differently, the run fails with a clear `AWAITING_EVENT:` or `UNEXPECTED_EVENT:` code, and the expectation can be adjusted.
5. **Run start and cleanup aren't platform-audited.** Adding audit rows would need a new action or system job in `platform-audit.ts`, a shared file. The intents themselves (key prefix `sim:`) and the script output are the record.
6. **The template text is a real security notice.** `system.mfa_change` ("New two-factor backup codes were created") is the only `system.*` template, and no dedicated test template exists. It goes only to simulator mailboxes.
7. **Latency is measured on a system intent.** The targets were defined for authentication mail, but these intents are `SYSTEM`. The table reports them against the same 5 s / 10 s figures, as the brief asked.

## Not done

- Not run against AWS or the VPS, and not in Docker. The exact Compose command should be confirmed against the deployed project at Phase H time, as the runbook says.
- The ledger and handoff are not updated: they are off-limits for this task.
