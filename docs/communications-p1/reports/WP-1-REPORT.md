# WP-1 report: communications service foundation (P1-1.1, P1-1.2, P1-1.3, image/Compose part of P1-1.7)

**Date:** 13 December 2026. **State:** implemented locally, then tested locally. Not reviewed, committed, deployed or integration-tested. Nothing was started on the VPS and no AWS call was made. No dependency was installed, no git write was made, and no production setting was changed. Everything is **dark**: `COMM_SERVICE_ENABLED` defaults to false, and in this build even `true` starts no work (no work loops exist yet).

Out of scope and not done: P1-1.4/1.5 (migrations and the harness; another agent), P1-1.6 (signed routes; WP-3), and `deploy/vps/scripts/deploy-communications.sh` (the `deploy/vps/scripts/**` folder is off-limits for this WP; see "Next step").

## 1. Files

### Created (new paths, P1 only)
- `packages/communication-contracts/src/`:
  - `signature.ts`: moved verbatim from the CRM. The only addition is `isUsableCommSigningKey`, the same key rule.
  - `envelopes.ts`: strict zod schemas: `ClaimRequest/ClaimedMessage/ClaimResponse`, `EligibilityRequest/Response`, `PayloadRequest/Response`, `OutcomeReport`, `PingRequest/Response`.
  - `errors.ts`: spec §6 codes plus the claim/lifecycle codes.
  - `workloads.ts`: six workloads, of which four can be claimed, plus a list parser.
  - `version.ts`: `COMM_CONTRACT_VERSION = 1`.
  - `index.ts`.
- `apps/communications/tsconfig.json`
- `apps/communications/src/`:
  - `role.ts`: role specs.
  - `config.ts`: env settings, ambient-AWS refusal, `describeConfig`.
  - `errors.ts`.
  - `secrets.ts`: secret files, G5 checks, rotation fingerprint, URL and signing-key parsers.
  - `aws-credentials.ts`: `createAwsCredentials(role)` and the profile-file checks.
  - `log.ts`: JSON logs with redaction.
  - `health.ts`: `/livez`, `/readyz` and the readiness aggregator.
  - `heartbeat.ts`
  - `shutdown.ts`: drain.
  - `db.ts`: pg pool and DB check.
  - `redis.ts`: ioredis client and Redis check.
  - `service.ts`: wires one role.
  - `main.ts`
  - `credential-check.ts`, plus `ops/credential-check.ts` (the command).
- `deploy/vps/communications.env.example`: the service's settings template. The plan called it `.env.communications.example`, but `.gitignore` ignores `.env*`, so it follows the existing `backup.env.example` convention. The real file is still `deploy/vps/.env.communications`.
- Tests:
  - `tests/communication-contracts.test.ts`
  - `tests/communications-service/`:
    - `config`, `secrets`, `aws-credentials`, `log-redaction`, `health`, `shutdown`, `service`, `credential-check`, `import-boundary`, `compose-config`, `env-documented` (each `.test.ts`)
    - `helpers.ts`
- This report.

### Shared files modified (commit after P0)
Each P1 hunk is marked "Communications P1". Several of these files also carry **uncommitted P0 edits**. The owner should commit P0 first, then these hunks.

| File | Change |
|---|---|
| `src/lib/server/comm-service-signature.ts` | Body replaced by `export * from "@comm/contracts/signature"` (E6). The existing 21 tests are unchanged and pass; the exports are the same objects (tested). |
| `tsconfig.json` | `paths` gains `"@comm/contracts/*": ["./packages/communication-contracts/src/*"]`. |
| `package.json` | Scripts only: `lint:crm` adds `apps/communications packages/communication-contracts`. New: `typecheck:comm`, `test:comm`, `comm:service`, `comm:credential-check`. **No dependency change.** |
| `eslint.config.mjs` | `no-restricted-imports` overrides. The service may not import `@/*`, `next`, `react`. The contracts package also may not import `pg`, `ioredis`, `bullmq` or `@aws-sdk/*`. |
| `scripts/check-env-documented.js` | A second pass checks `apps/communications/src` (`env.NAME` and `process.env.NAME`) against `deploy/vps/communications.env.example`. The CRM pass is unchanged. |
| `.github/workflows/ci.yml` | `npm run typecheck:comm` after "Type check". The image job builds `--target communications` (not published). |
| `Dockerfile` | New stage `communications`, placed **before** `runner` so the default target is unchanged. The `runner` stage also copies `packages/` so tsx-run CRM code can resolve the `@comm/contracts` alias. |
| `deploy/vps/docker-compose.yml` | New services `communications-sender`, `communications-events` and `comm-redis` (profile `comm`). New networks `comm-redis-net` and `comm-net` (both `internal: true`), six `comm_*` secrets (opt-in, `/dev/null` fallback) and volume `comm-redis-data`. **No existing service changed.** |
| `deploy/vps/.env.example` | Appended, commented: the `COMM_*_HOST_FILE` switches, `COMM_IMAGE` and `COMM_VERSION`. |
| `deploy/vps/README.md` | A "Communications Service (P1, not deployed yet)" section with the bring-up, readiness, credential-check and rotation commands. |

Not touched: migrations, `scripts/communications-p0-isolation-check.ts`, `scripts/lib/**`, `communications.ts`, `secret-*.ts`, telephony/voice files, `deploy/vps/scripts/**`, the shared records (LEDGER/HANDOFF/PROGRESS/TRACEABILITY/NEXT_AGENT_PROMPT) and `apps/unnatividya`.

## 2. Runtime design

- **One image, two roles.**
  - Image: Dockerfile target `communications` (`node:24-bookworm-slim`, root `node_modules` from the `deps` stage, no `next build`). npm and corepack are removed and Debian upgrades are applied.
  - Command: `node_modules/.bin/tsx --tsconfig apps/communications/tsconfig.json apps/communications/src/main.ts`.
  - `COMM_ROLE` must be `sender` or `events`. Anything else, including unset, exits with code 78 and prints only the code and setting name.
- **User:** uid/gid **10010** (`comm`), not the CRM's 1001. Code and `node_modules` are root-owned, so the service cannot change them. Compose adds `user: "10010:10010"`, `read_only: true`, a `tmpfs /tmp`, `cap_drop: [ALL]` and `no-new-privileges`. There are no `ports`; only port 8080 is exposed internally. In production the service refuses to run as uid 0.
- **Compose isolation:**
  - All three services are in `profiles: ["comm"]`, so `docker compose up -d` and `deploy.sh` (`web worker`) never start them.
  - Settings come from `env_file: .env.communications` (`required: false`), never the CRM's `.env`.
  - `mem_limit 512m` and `cpus 0.75` are spec placeholders until group 4. `stop_grace_period` is 60 s. The healthcheck calls `/livez`.
- **Per-role differences:**

| | communications-sender | communications-events |
|---|---|---|
| Secret files (`/run/secrets/…`) | `comm_aws_ses_sender`, `comm_database_url`, `comm_redis_url`, `comm_signing_keys` | `comm_aws_sqs_events`, `comm_database_url`, `comm_redis_url` |
| AWS profile (only section allowed in its file) | `comm-send` | `comm-events` |
| Heartbeat / Postgres `application_name` / Redis client name | `comm-sender` | `comm-events` |
| Default drain (`COMM_DRAIN_TIMEOUT_MS`) | 45 s | 20 s |
| Networks | `data-pg`, `comm-redis-net`, `comm-net` | `data-pg`, `comm-redis-net` |
| Role-only settings | `CRM_INTERNAL_BASE_URL` (Compose: `http://web:3000`), `COMM_DISPATCH_WORKLOADS`, `COMM_SES_SEND_MODE` (default `simulator`; `live` parses but is never authorised by config), `COMM_SES_TEST_RECIPIENTS` | `COMM_EVENTS_ENABLED` |

- **Signing keys and the events role (decision made in this WP):** events gets **no** signing keys. It writes verified events into `comm.provider_event_inbox` and the CRM worker polls that table (G2 §4.2, "project provider events: no call"), so events never calls the CRM. This is documented in `role.ts`, and a test checks it.
- **Events runs while the sender is stopped:** neither service `depends_on` the other (tested). Both depend only on `postgres` and `comm-redis` being healthy, and each has its own readiness, heartbeat and drain.
- **comm-redis** (E9):
  - Runs `redis:7-alpine` with `--appendonly yes --maxmemory 128mb --maxmemory-policy noeviction`, its own volume, and only the internal `comm-redis-net`.
  - The password comes from its own secret file `comm_redis_password`, never `REDIS_PASSWORD`. It is fed to `redis-server -` on **stdin** through a heredoc, so it is not on the command line, in `docker inspect` or on disk.
  - A missing or empty file stops the container (fail closed).
  - The healthcheck uses `REDISCLI_AUTH` read from the file.
- **Health:**
  - `/livez` returns 200 while the event loop's heartbeat is fresh (three missed 15 s ticks = stale). It never depends on the DB, Redis, SES or the CRM.
  - `/readyz` returns 200 only when every check of **this role** passes. The body holds booleans and stable codes only. The checks are:
    - `file.<name>` for each of the role's files: present, regular file, readable, not group- or world-readable (production), well-formed, **unchanged since start**. Codes: `SECRET_FILE_MISSING`, `SECRET_FILE_NOT_CONFIGURED` (the `/dev/null` mount), `SECRET_FILE_UNREADABLE`, `SECRET_FILE_PERMISSIONS`, `SECRET_FILE_EMPTY`, `SECRET_FILE_INVALID`, `AWS_PROFILE_MISSING`, `AWS_FILE_FOREIGN_PROFILE`, `AWS_PROFILE_UNSUPPORTED_KEYS`, `AWS_PROFILE_INVALID`, `stale_credentials`.
    - `db`: `select current_user`. In production it must be `comm_service`, otherwise `DB_WRONG_ROLE`.
    - `redis`: PING. In production `maxmemory_policy` must be `noeviction`, otherwise `REDIS_EVICTION_POLICY`.
    - `heartbeat`.
    - `shutdown`: `DRAINING` while draining.
  - The CRM signed-ping check (WP-3) and the SES account check (WP-7) are not built yet.
- **Heartbeat:** every 15 s it touches `/tmp/<name>.heartbeat`. Sinks for the durable `comm.service_heartbeat` row are ready for WP-2/WP-6.
- **Shutdown:** on SIGTERM/SIGINT it stops intake immediately, waits for tracked in-flight work up to the drain timeout, then closes the health server, Redis and pg (each close is capped at 5 s). Work still running at the timeout is left for lease or visibility expiry, and no outcome is recorded. A second signal exits at once. The exit code is 0 if fully drained, otherwise 1.
- **Logs:** JSON lines. The service has its own redactor, because it may not import the CRM's. It:
  - redacts G5 credential keys and content/recipient key words (body, html, text, link, subject, recipient, email, to, cc, bcc, content, payload);
  - masks AKIA/ASIA ids, Bearer/Basic credentials and v1:/v2: ciphertexts;
  - replaces URLs that carry a query string or user info, and e-mail addresses;
  - withholds an Error's message if it contains an e-mail address or URL, and keeps only the "at …" stack frames.
- **DB pool:** `pg` with `max` from `COMM_DB_POOL_MAX` (default 3; more than 5 refuses to start), `statement_timeout` 10 s and connect timeout 5 s. It is lazy: nothing connects until readiness asks.

## 3. Credential isolation and rotation

- **Never from the environment.** At startup, in the credential check and in `createAwsCredentials`, the service refuses to run if any of `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`, `AWS_PROFILE` or `AWS_SHARED_CREDENTIALS_FILE` is present, even when empty.
- **Only the role's files.** `config.spec.secrets` lists the role's files. A test with a recording fs proves the sender never opens `comm_aws_sqs_events` and events never opens `comm_aws_ses_sender` or `comm_signing_keys`.
  - The AWS file must contain **exactly one** section, the role's profile.
  - The profile may contain only `aws_access_key_id` and `aws_secret_access_key`. `role_arn`, `credential_process`, `sso_*`, `source_profile` and `aws_session_token` are refused, so the file can never make the SDK assume a role or run a process.
- **`createAwsCredentials(role)`** returns `fromIni({ filepath: <secretsDir>/<role file>, configFilepath: "/dev/null", profile })` from `@aws-sdk/credential-provider-ini`. There is no default chain, and no shared config file can add settings. A test shows it resolves the right key per role from a temp file with no network, and that the sender provider fails rather than falling back when only the events file exists. No SES/SQS clients and no SES/SQS packages were added.
- **Host files:**
  - Folder `/opt/unnatify-secrets/comm/` (`root:root 0700`).
  - Files: `aws_ses_sender`, `aws_sqs_events`, `database_url`, `redis_url`, `signing_keys`, owned by **10010** with mode **0400**.
  - `redis_password` is `root:root 0400`, because it is read by root inside comm-redis before redis-server drops privileges.
  - They are switched on by `COMM_*_HOST_FILE` in `deploy/vps/.env`. When a switch is unset, Compose mounts `/dev/null`, so `docker compose config` and existing deploys keep working, and the container's `/readyz` reports `SECRET_FILE_NOT_CONFIGURED`.
- **SDK caching:**
  - `@smithy` keeps a module-level promise cache of each ini file's contents, per path.
  - Each SDK client memoizes the resolved static credentials, which have no expiry.
  - So a running process never picks up a new key. `ignoreCache` is deliberately not used.
- **Rotation is per role and independent:**
  1. Write the new key to a new file and `mv` it over the old path (new inode, atomic).
  2. Recreate only that container: `--profile comm up -d --no-deps --force-recreate communications-sender`.
  3. Inside a running container the bind mount still points at the old inode. The readiness check re-stats the file (dev, ino, size, mtime, ctime, and `nlink === 0` for a replaced host file) and reports **`stale_credentials`** until the container is recreated.
  4. The other role is untouched.
- **`credential-check` command:** `node_modules/.bin/tsx --tsconfig apps/communications/tsconfig.json apps/communications/src/ops/credential-check.ts` (or `npm run comm:credential-check` locally), run inside each container as its own user.
  - It reports, per file: present and regular, mode (e.g. `0400`), owner uid against process uid (it must match in production), the AWS profile check, local SDK provider resolution, and the shape of the other role files.
  - It prints no key, key id or URL.
  - **STS GetCallerIdentity:** `@aws-sdk/client-sts` is **not installed**, so the command reports `sts: not_installed` and needs the owner's dependency install. The code path is implemented: a dynamic import that prints only the ARN, or the error *name* on failure, and it is unit-tested with a fake STS module.

## 4. Owner dependency actions (nothing installed by engineering)

1. **`@aws-sdk/credential-provider-ini` (3.973.35)** resolves today only as a hoisted transitive dependency of `@aws-sdk/client-s3`. It is verified with `require.resolve`, a test covers it, and it is present in the lockfile, so `npm ci` and the image get it. It was **not** added to `package.json`, because that alone would fail `lockfile:check` and `npm ci` until the lockfile is regenerated.
   - **Recommendation:** pin it as a direct dependency in the same `npm run lockfile:update` and move-aside install as WP-7's `@aws-sdk/client-sesv2` and `@aws-sdk/client-sqs`, at a version matching the client-s3 family.
2. **`@aws-sdk/client-sts`** (optional, same family). Install it only if you want `credential-check` to prove the caller ARN. Without it the check covers readability, ownership, permissions, profile and provider.
3. Tests use `js-yaml`, which is already installed as a dev dependency of eslint.

## 5. Test results (Node 24.24.0)

| Command | Result |
|---|---|
| `npx vitest run tests/communication-contracts.test.ts tests/comm-service-signature.test.ts` | 2 files, 30 tests passed (21 existing + 9 new) |
| `npm run test:comm` (13 files) | **13 files, 101 tests passed** |
| `npx vitest run` (full suite, once) | **404 files, 4972 tests passed** |
| `npx tsc --noEmit -p .` | **0 errors** (final run; an earlier run showed 1 error in the other agent's `scripts/communications-p0-isolation-check.ts`, since fixed by them) |
| `npm run typecheck:comm` | 0 errors |
| eslint on every changed or new file | 0 problems |
| `npm run lint:crm` (now includes the new folders) | exit 0 |
| eslint scratch check: `import "@/lib/db/query"` in the service and `import "pg"` in contracts | both reported as `no-restricted-imports` errors; scratch files removed |
| `npm run env:check` | CRM: all 56 documented; service: all 13 documented in `communications.env.example`. The negative case is tested in `env-documented.test.ts`. |
| `npm run lockfile:check` | matches (unchanged) |
| YAML parse of `docker-compose.yml` and `ci.yml` (PyYAML, js-yaml) | ok |

**Manual local checks (no Docker):**
- **Events role, development, no DB or Redis:** `/livez` returned 200. `/readyz` returned 503 with `DB_UNREACHABLE` and `REDIS_UNREACHABLE`. SIGTERM logged `drained` with exit 0.
- **Disposable PG16 cluster** (127.0.0.1:55433, `p1_wp1_smoke`, target asserted, removed afterwards) **plus local Redis 8** started exactly like comm-redis (`redis-server -` with `requirepass` on stdin, noeviction):
  - events in **production** mode as `comm_service`: **`/readyz` 200**, every check true;
  - as another login: 503 with `DB_WRONG_ROLE`;
  - the Redis password did not appear in the process arguments.
- **comm-redis start script:** the Compose `command` was extracted with `$$`→`$` and run in `/bin/sh` with a stand-in entrypoint. A missing file exits 1 with a message. With the file present, argv is `redis-server - --appendonly yes …` and stdin is `requirepass <pw>`.
- **`credential-check` command:** ok for the events role, with `sts: not_installed`. With `AWS_PROFILE` set it refuses. `COMM_ROLE=both` exits 78 with `COMM_ROLE_INVALID`.

## 6. Not validated (no Docker locally)

- `docker build --target communications .` (CI now builds it), the image size, and whether tsx's cache works with `read_only` + `tmpfs /tmp`.
- `docker compose -f deploy/vps/docker-compose.yml config --quiet`, with and without `--profile comm` and the `COMM_*_HOST_FILE` switches. This was validated only by YAML parsing and review.
- comm-redis inside the real `redis:7-alpine` container. The `redis-server -` stdin config and the entrypoint's privilege drop were verified only with Redis 8 on the host and a shell simulation. The healthcheck with `REDISCLI_AUTH` was not tested.
- Bind-mounted secret behaviour inside Docker:
  - that a host file owned by 10010/0400 is readable by the container user and by no other container;
  - that replacing the host file shows `nlink 0` on the old inode inside the container (the `stale_credentials` signal). Locally the test proves inode, size, mtime and ctime changes, not the Docker bind-mount case.
- `internal: true` networks, healthchecks, memory and CPU limits, and `stop_grace_period` against a real drain.
- The CI steps themselves (they run on the next push), and the STS call (package absent; tested only with a fake).
- The PG16 isolation harness (owned by the other agent; not run by this WP).

## 7. Deviations from the plan text (documented, small)

1. Secret files use fixed names under `COMM_SECRETS_DIR` (default `/run/secrets`), matching the owner's paths, instead of `COMM_*_FILE` variables. AWS profile names are constants (`comm-send`, `comm-events`), not `COMM_AWS_PROFILE_*` settings. `AWS_SHARED_CREDENTIALS_FILE` is forbidden, per owner decision 2.
2. The service imports the contracts package through **relative paths**, not the tsconfig alias. That way tsx (in an image without the root tsconfig), vitest (whose root tsconfig excludes `apps`) and tsc all resolve it with no path mapping. The CRM side keeps the `@comm/contracts/*` alias.
3. The image is a target in the root `Dockerfile` (owner's wording), not `apps/communications/Dockerfile`.
4. The env template is named `communications.env.example`, because `.env*` is gitignored.
5. `web` is **not** attached to `comm-net` yet. Attaching it would recreate web on the next `up -d`, and nothing calls the CRM before WP-3. WP-3 adds it, together with the CRM copy of the signing keys (`crm_comm_signing_keys`, already a placeholder comment in Compose).
6. No `deploy-communications.sh`, because `deploy/vps/scripts/**` was off-limits. The README gives the explicit commands.
7. Readiness has no CRM-ping check (WP-3) and no SES check (WP-7) yet.
8. Contract v1 envelopes are a draft for WP-5. Beyond the plan list they add `EligibilityResponse`, `PayloadResponse` and `PingRequest`.

## 8. Recommended next step

1. Owner reviews this WP. WP-2 (the other agent's migrations and harness) then unlocks WP-3: the signed internal routes and nonce store, `web` joining `comm-net`, the CRM's `crm_comm_signing_keys` secret, the CRM-ping readiness check in the sender, and `deploy-communications.sh` if the owner allows that folder.
2. At the next lockfile update (WP-7), pin `@aws-sdk/credential-provider-ini` as a direct dependency. Decide whether to add `@aws-sdk/client-sts` for the ARN proof.
3. After the owner commits P0 and CI runs: check that the new "Build the communications image" step and `typecheck:comm` pass, and record the image digest.
4. HANDOFF, LEDGER and TRACEABILITY were intentionally not edited (per instructions). Suggested LEDGER line: "WP-1 implemented locally, then tested locally (101 service tests, full suite 4972 passing); dark; not committed or deployed; see reports/WP-1-REPORT.md."
