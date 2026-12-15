# P2 provisioner wiring report

**Date:** 13 December 2026.

**Spec:** the "Wiring" list in `DOMAIN-SETUP-REPORT.md` §5, items 1–8 (item 6, `deploy/vps/.env.example`, was already done and is off-limits).

**State:** implemented and tested locally only. Nothing was reviewed, committed, deployed or run against AWS, a real CRM or Docker.

What was not done:
- no git write;
- no npm install;
- no VPS change;
- nothing in `apps/unnatividya`.

Files left alone as instructed:
- `dispatch/**`
- `crm-client/**`
- `packages/communication-contracts/**`
- `comm-claims.ts`
- `src/app/api/internal/communications/**`
- `deploy/vps/.env.example`
- the LEDGER and HANDOFF files

## 1. Files changed

| File | Change |
|---|---|
| `apps/communications/src/role.ts` | `COMM_ROLES` gains `provisioner`. Its spec: `heartbeatName: "comm-provisioner"`, `awsSecret: "comm_aws_provisioner"`, `awsProfile: "comm-provision"`, `secrets: ["comm_aws_provisioner", "comm_signing_keys"]` (no database or Redis file), `defaultDrainTimeoutMs: 30_000`. `CommSecretName` and the three spec unions are widened |
| `apps/communications/src/config.ts` | Adds `ServiceConfig.provisioner`, set to `loadProvisionerSettings(env, base)` for the provisioner role only; the events branch now tests `role === "events"`. `describeConfig` adds `provisioner: describeProvisionerSettings(...)` (null for other roles) |
| `apps/communications/src/service.ts` | Provisioner wiring, see §2 |
| `apps/communications/src/provisioning/runtime.ts` | Comments only: the header, and the `crm` input is now documented as the service's shared client |
| `apps/communications/src/main.ts` | Comment only (`sender\|events\|provisioner`) |
| `deploy/vps/docker-compose.yml` | New service `communications-provisioner` and top-level secret `comm_aws_provisioner: file: ${COMM_AWS_PROVISIONER_HOST_FILE:-/dev/null}`. Comments updated (network list, secret map, "six files") |
| `deploy/vps/scripts/deploy-communications.sh` | New opt-in flag `--with-provisioner`, see §4 |
| `deploy/vps/communications.env.example` | Comments only: the provisioner block header no longer says "not wired yet", and it notes that `COMM_SERVICE_ENABLED=true` is also needed |
| `tests/communications-service/helpers.ts` | Fake provisioner AWS file plus `provisionerFiles()`. The two new fake values were added to `ALL_SECRET_VALUES` |
| `tests/communications-service/config.test.ts` | Role list, provisioner spec, the 30 s drain, and provisioner settings (dark default, required settings, region and production endpoint refusals, never read by sender or events, summary) |
| `tests/communications-service/service.test.ts` | 10 provisioner tests, see §3 |
| `tests/communications-service/secrets.test.ts` | "each role opens only its own files" now covers all three roles. The provisioner opens exactly its two files |
| `tests/communications-service/aws-credentials.test.ts` | Provisioner target and resolution. `awsCredentialsTarget("provisioner")` gives the same file and profile as `provisioning/credentials.ts` |
| `tests/communications-service/compose-config.test.ts` | Provisioner checks, see §4 |
| `tests/deploy-communications-script.test.ts` | 4 `--with-provisioner` and default-behaviour tests |

## 2. `service.ts` behaviour

**Readiness.** The `db` and `redis` checks are added only when the role's spec lists `comm_database_url` or `comm_redis_url`.
- Sender and events: unchanged (both checks present, tested).
- Provisioner: the readiness checks are `file.comm_aws_provisioner`, `file.comm_signing_keys`, `heartbeat`, `shutdown` and `crm_ping`, plus `provisioner` when the loop is meant to run.
- Pools: none are created because the provisioner has no database or Redis files.

**`crm_ping`.** The provisioner builds WP-3's signed `createCrmClient` from `settings.crmInternalBaseUrl` with its own signing keys. If no URL is set, the check reports `CRM_NOT_CONFIGURED`; Compose always sets `http://web:3000`. The same client goes to the runtime through `createProvisioningCrmClient(crmClient)`, so ping and claim/report share one base URL and one key source. It also lets tests inject `crmFetch`.

**Loop start conditions.** `createProvisionerRuntime({ settings, secretsDir, signingKeys, log, track: work => shutdown.track(work), crm, api })` is called only when every condition holds. Otherwise it is not built and no AWS client exists. Each unmet condition gives a code:

| Condition | Code if not met |
|---|---|
| `COMM_TENANT_PROVISIONING_ENABLED=true` | `COMM_TENANT_PROVISIONING_DISABLED`: silent, health only, logs `provisioner_disabled` |
| `COMM_SERVICE_ENABLED=true` | `COMM_SERVICE_DISABLED` |
| Usable signing keys | `SIGNING_KEYS_UNAVAILABLE` |
| Valid AWS file | `AWS_CREDENTIALS_UNAVAILABLE` |

When provisioning is enabled but the loop is not started:
- the service logs `provisioner_not_started` with the code;
- with the service switch on, readiness also reports `provisioner: PROVISIONER_NOT_STARTED`.

**Running loop.**
- `loop.start()` is called after the health server listens.
- Shutdown registers `onStopIntake("provisioner", async () => { await loop.stop(); })`, so the current cycle finishes, and the 30 s drain also covers it through `track`.
- Readiness `provisioner` reports `PROVISIONER_STOPPED` once the loop is no longer running.

**Role separation.**
- The dispatcher and SQS intake are gated on `config.sender` and `config.events`, which are null for the provisioner.
- The provisioner loop is gated on `config.provisioner`, which is null for sender and events because `loadConfig` never reads the provisioner settings for them.

**New test seam.** `deps.provisioner.api` takes an SES API stand-in. `RunningService.provisioner` exposes the loop, or null.

## 3. Service tests added (all passing)

1. **Dark by default.**
   - Live, and ready with exactly the five checks above.
   - No `db` or `redis` check.
   - No loop, no claim, no SES call.
   - `dispatch`, `eventIntake` and `ses` are all null.
2. **No files.** Only its own two file codes plus `crm_ping: CRM_KEYS_UNAVAILABLE`. No other role's file name, no database or Redis name.
3. **Provisioning on, service switch off.** Nothing starts, no claim, logs `COMM_SERVICE_DISABLED`.
4. **Service switch on, provisioning off.** Nothing starts, no `provisioner` check, logs `provisioner_disabled`.
5. **Enabled without signing keys.** Not started; readiness reports `PROVISIONER_NOT_STARTED`.
6. **Enabled with the wrong profile in the AWS file.** Not started; logs `AWS_CREDENTIALS_UNAVAILABLE`.
7. **Enabled.**
   - The loop posts the signed `provisioning/claim` (fake CRM, empty job list).
   - Readiness is 200 with `provisioner` and `crm_ping` true, and no `db` or `redis`.
   - No SES call; no secret appears in readiness or the logs.
   - Shutdown drains, and the loop stops.
8. **Drain.** With a claim held in flight, shutdown does not finish until the claim is released. It then reports `{drained: true, abandoned: 0}` and makes no further claim.
9. **Role separation, provisioner side.** Given every sender and events setting and file (service on, events on with the intake settings and a fake SQS, `COMM_DISPATCH_WORKLOADS=auth`, `COMM_SES_SEND_MODE=simulator`):
   - no dispatcher, no SES sender adapter, no SQS intake;
   - zero SQS receives;
   - none of the `quota`, `limiter`, `dispatch`, `ses`, `events_intake`, `db` or `redis` checks, and no other role's file check.
10. **Role separation, sender and events side.** Both get the provisioner's files and have provisioning plus the service switch on:
    - `provisioner` is null;
    - no claim, no SES call;
    - no `provisioner` or `file.comm_aws_provisioner` check;
    - their `db` and `redis` checks are still present.

## 4. Compose and deploy script

**`communications-provisioner` in Compose.**
- `profiles: ["comm"]`, `COMM_ROLE: provisioner`, `CRM_INTERNAL_BASE_URL: http://web:3000`, `PORT` and `COMM_SECRETS_DIR` as in the other two.
- Secrets: `comm_aws_provisioner` and `comm_signing_keys`.
- Networks: `comm-net` (to web) and `comm-egress` (SES management API). Not on `data-pg` or `comm-redis-net`.
- No `depends_on` at all, and no ports or volumes.
- The test checks these keys are **identical** to `communications-sender`: image, build, restart, init, user 10010, read_only, tmpfs, cap_drop, security_opt, env_file, expose, mem_limit, cpus, stop_grace_period and healthcheck.
- It also checks:
  - only the provisioner mounts `comm_aws_provisioner`;
  - only web, the sender and the provisioner are on `comm-net`;
  - only the three comm runtime containers are on `comm-egress`;
  - the top-level secret entry is the `/dev/null` opt-in.

**`deploy-communications.sh`.**
- The default is unchanged: `APP_SERVICES="communications-events communications-sender"`.
- `--with-provisioner` appends `communications-provisioner` to `APP_SERVICES`, so it follows the same path as the other two:
  - the compose service-existence check;
  - pull;
  - `up -d --no-deps --wait`;
  - `/readyz` probe;
  - revert or fail-closed stop;
  - history line.
- `--build` still builds once through the sender, since all three share one image.
- The header documents the single-container recreate for rotating the provisioner key.
- Tests prove:
  - the default never names the provisioner in any docker call (success, revert and first-deploy-failure paths);
  - with the flag, it is pulled, recreated and checked;
  - a provisioner that isn't ready reverts all three, and on a first deploy all three are stopped;
  - an old checkout without the service is refused before anything changes, while a run without the flag still deploys P1 on it.

## 5. Results (Node v24.24.0, `PATH` as instructed)

| Command | Result |
|---|---|
| `npm run typecheck:comm` | exit 0 |
| `npm run test:comm` | exit 0. Test files: 38 passed, 5 skipped (43). Tests: 462 passed, 31 skipped (493). The skipped suites need Redis or PG |
| Redis/PG suites, run against a throwaway Redis 6395 and a disposable PG16 cluster on 127.0.0.1:55490 (`unix_socket_directories=''`, SCRAM for host connections) | exit 0. 6 files, 55 tests passed, 0 skipped. The files: `dispatch-service-e2e` (sender `startService` on real Redis + PG16), `dispatch/runtime-redis`, `dispatch/attempts-pg`, `limits/store-conformance`, `limits/usage-rebuild-pg` and `service.test`. Neither password appears in the log |
| `npx vitest run tests/deploy-communications-script.test.ts tests/communications-service/compose-config.test.ts` | exit 0, 31 tests passed. The deploy-script test is outside `test:comm`, so it was run separately |
| `npx tsc --noEmit -p .` | exit 0 |
| eslint on the 12 changed TS files | exit 0, no output |
| `npm run lint:crm` | exit 0 |
| `npm run env:check` | exit 0. All 64 CRM settings and all 28 communications settings are documented |
| `bash -n deploy-communications.sh` | ok |

**Cleanup.**
- The Redis was shut down `nosave` and the PG cluster stopped with `-m fast`.
- `prov-pg/`, `prov-redis/` and both password files were deleted. Nothing listens on 55490 or 6395 any more.
- The dev database was never used.
- Logs are `prov-*.log` in the session scratchpad.
- A temporary debug test file was created in `tests/communications-service/` and then deleted. It had found that my fake AWS secret was 39 characters long, not 40.

## 6. Not run or not validated

- **`events/pg-inbox-writer-native.test.ts`.** It needs a fully migrated database with the hardened `comm_service` role (`COMM_INBOX_TEST_DATABASE_URL`). It is not affected by this change.
- **`dispatch/performance.test.ts`.** It also needs `COMM_PERF_SECONDS`.
- **Not run:** the full `npx vitest run`, shellcheck (not installed) and `docker compose config`, since Docker is not allowed.
- **The provisioner as a real container.** Not built or started: no image, no `/livez` healthcheck in Docker, no real `web` on `comm-net`, no egress to `email.ap-south-1.amazonaws.com`.
- **Real AWS.** There is no IAM user yet (approval A2), so the real `fromIni` file → SESv2 path was not exercised. Only the injected SES stand-in was used, and an empty claim makes no SES call. The full PROVISION → VERIFIED loop was proven earlier by the domain-setup slice's PG16 smoke, with the runtime called directly.
- **Unchanged and still possible later:** `provisioning/credentials.ts` still builds its own provider. `createAwsCredentials("provisioner")` now resolves to the same file and profile (tested), so the duplicate can be removed in a later cleanup.
- **Records:** HANDOFF, LEDGER, PROGRESS and TRACEABILITY were not updated (off-limits; the coordinator owns them). The P2 runbook should gain:
  - `deploy-communications.sh <version> --with-provisioner`;
  - the host file `COMM_AWS_PROVISIONER_HOST_FILE` (uid 10010, mode 0400);
  - the rotation recreate.
