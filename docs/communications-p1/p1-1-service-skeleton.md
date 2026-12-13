# P1 — Section 1: Service skeleton, `comm` schema and signed internal routes

> Plan only (13 December 2026). Nothing here is built. Start only after the [P1 entry criteria](P1_PLAN.md#3-entry-criteria-p1-implementation-may-start-only-when-all-hold). Migration numbers are the next free ones at implementation time (the latest today is 0168); never hard-code them in advance.

## Section summary

This section creates the independent service and its least-privilege boundary, per the owner-approved [Group 2 design](../communications-phase-0/G2_SERVICE_PRINCIPAL_DESIGN.md):
- a small contracts package that both the CRM and the service import;
- the `apps/communications` service: configuration from secret files, health and readiness, graceful drain, redacted structured logs; it never imports the CRM;
- the `comm` schema and the `comm_service` role, migrated for real (P0 only had a fixture);
- the signed internal route wrapper with the durable nonce store, mounted on one `ping` route behind a flag;
- the Docker image, Compose service, a dedicated comm Redis and the networks, deployed dark.

Requirements: D01; T01 (service paths), T25/T29 foundations. Nothing in this section sends email.

**What existing users will notice:** nothing. New routes return 404 until `COMM_INTERNAL_API_ENABLED=true`; the container does nothing until `COMM_SERVICE_ENABLED=true`.

**Migrations used:** M-A (`comm` schema, role, tables, grants) and M-B (nonce table), see [P1_PLAN §6](P1_PLAN.md#6-migrations-needed-described-numbers-are-the-next-free-ones-at-implementation-time).

**Order:** 1.1 → 1.2 → 1.3, and 1.4 → 1.5 → 1.6 in parallel with 1.2/1.3; 1.7 last.

**Task list**
- P1-1.1 Contracts package; move the signing primitives into it
- P1-1.2 `apps/communications` skeleton: config, secrets, logs, health/readiness, drain, import boundary
- P1-1.3 Build, lint, test, CI and env-documentation wiring
- P1-1.4 Migrations M-A and M-B: `comm` schema, `comm_service` role, append-only tables, nonce store
- P1-1.5 Harness: G2 §7 role tests run against the real migration
- P1-1.6 Signed internal route wrapper, nonce store, signed `ping` route (flagged)
- P1-1.7 Dockerfile, Compose service, comm Redis, networks and a separate deploy target (dark)

---

### Task P1-1.1: Contracts package; move the signing primitives into it (D01, G2 §5)

**Why:** The service and the CRM must agree on envelopes, error codes, workload names and the request signature, but the service must not import CRM code (`@/lib/...`). The signing module that P0-34 wrote lives in the CRM tree today, so the service cannot use it without pulling in the CRM graph.

**Files:**
- Create: `packages/communication-contracts/src/index.ts`, `src/signature.ts` (moved logic), `src/workloads.ts`, `src/envelopes.ts`, `src/errors.ts`, `src/version.ts`
- Modify: `src/lib/server/comm-service-signature.ts` becomes a re-export of `@comm/contracts/signature` (same export names: `COMM_SIGNATURE_HEADER`, `COMM_SIGNATURE_AUDIENCE`, `COMM_SIGNATURE_MAX_SKEW_SECONDS`, `COMM_NONCE_TTL_SECONDS`, `signCommRequest`, `verifyCommRequest`, `checkCommClaimFence`, and the types)
- Modify: `tsconfig.json` `compilerOptions.paths` adds `"@comm/contracts/*": ["./packages/communication-contracts/src/*"]` (the CRM only; the service gets its own tsconfig in 1.3)
- Test (create): `tests/communication-contracts.test.ts`
- Test (unchanged, must still pass): `tests/comm-service-signature.test.ts` (21 cases)

**Interfaces:**
- Consumes: Node `crypto` only. `zod` (already a root dependency) for envelope schemas.
- Produces:
  - `COMM_WORKLOADS = ["auth","interactive","transactional","campaign","events","provisioning"] as const` and `type CommWorkload`.
  - `COMM_CONTRACT_VERSION` (integer, starts at 1); every request/response carries `contractVersion`.
  - Zod schemas: `ClaimRequest`, `ClaimResponse`, `EligibilityRequest`, `PayloadRequest`, `OutcomeReport`, `PingResponse` (shapes defined in [p1-2](p1-2-intent-outbox-dispatch.md) 2.4–2.5).
  - `CommErrorCode` union with the spec §6 stable errors plus `CLAIM_NOT_FOUND`, `CLAIM_SUPERSEDED`, `CLAIM_EXPIRED`, `EXPIRED`, `PAYLOAD_CONSUMED`, `UNKNOWN_ACCEPTANCE_OPEN`.
  - The package has **no** dependency on `next`, `pg`, `ioredis`, `bullmq` or anything under `src/`.

- [ ] **Step 1: failing test.** `tests/communication-contracts.test.ts`:
  - imports `signCommRequest`/`verifyCommRequest` from `@comm/contracts/signature` and round-trips a request (same expectations as the existing suite's first case);
  - `src/lib/server/comm-service-signature.ts` exports are the **same function objects** as the package exports (`expect(crmModule.verifyCommRequest).toBe(pkg.verifyCommRequest)`);
  - a static import scan: no file under `packages/communication-contracts/src` imports `@/`, `next`, `pg`, `ioredis` or `bullmq` (read files with `fs`, regex on import specifiers);
  - `ClaimResponse.parse` rejects an object with an extra `tenantId` override field in the request schema (strict schemas) and rejects a missing `contractVersion`.
- [ ] **Step 2: run and see it fail.** `npx vitest run tests/communication-contracts.test.ts` → module not found.
- [ ] **Step 3: implementation.** Move the body of `comm-service-signature.ts` unchanged into `packages/communication-contracts/src/signature.ts`; leave the CRM file as `export * from "@comm/contracts/signature"` plus a comment pointing at the package. Add the workload list, error union, version and strict zod schemas. No behavior change to signing.
- [ ] **Step 4: run and see them pass.** `npx vitest run tests/communication-contracts.test.ts tests/comm-service-signature.test.ts` → all pass (21 existing + new).
- [ ] **Step 5: Verify.** `npx tsc --noEmit -p .` → 0; `npm run lint:crm` → no errors; `npm test` → full suite passes.
- **Manual check:** none (no runtime surface).

---

### Task P1-1.2: `apps/communications` skeleton (D01, spec §19)

**Why:** D01 requires an independent container with health/readiness, graceful shutdown, validated env, secret files and redacted logs. Liveness must not fail just because SES or the CRM is down; readiness must show it (P0 §2 "Queues and provider budgets").

**Files:**
- Create: `apps/communications/src/main.ts` (boot, signal handling, start HTTP server and, when enabled, the loops added in p1-2/p1-3)
- Create: `apps/communications/src/config.ts` (read env and `*_FILE` secrets, validate with zod, freeze; `describeConfig()` returns a redacted summary)
- Create: `apps/communications/src/log.ts` (JSON lines: `ts, level, msg, traceId, scope, tenantRef, intentRef, workload, errorCode`; a redaction pass removes keys matching `/token|secret|password|authorization|body|html|text|link/i` and any value that looks like a URL with a query string)
- Create: `apps/communications/src/health.ts` (HTTP on `PORT`, default 8080: `GET /livez` = process loop alive; `GET /readyz` = DB reachable as `comm_service`, comm Redis reachable, CRM signed ping OK, and when sending is enabled the SES account check passes; returns JSON of booleans only)
- Create: `apps/communications/src/shutdown.ts` (on SIGTERM: stop claiming, stop SQS polling, wait for in-flight sends up to `COMM_DRAIN_TIMEOUT_MS` (default 45 000, below the Compose `stop_grace_period` of 60 s), then close pools)
- Create: `apps/communications/src/db.ts` (one `pg` Pool from `COMM_DATABASE_URL_FILE`, `max` from `COMM_DB_POOL_MAX` default 3, hard ceiling 5 until group 4 sets the budget; `application_name=comm-service`; statement timeout 10 s)
- Test (create): `tests/communications-service/config.test.ts`, `log-redaction.test.ts`, `health.test.ts`, `shutdown.test.ts`, `import-boundary.test.ts`

**Interfaces:**
- Consumes: `@comm/contracts/*`, `pg`, `ioredis` (root dependencies). Nothing under `src/`.
- Produces: env names (non-secret) `COMM_ENV`, `PORT`, `LOG_LEVEL`, `COMM_SERVICE_ENABLED`, `COMM_DISPATCH_WORKLOADS`, `COMM_EVENTS_ENABLED`, `COMM_SES_SEND_MODE`, `COMM_SES_TEST_RECIPIENTS`, `AWS_REGION`, `SES_RESOURCE_PREFIX`, `SES_CONFIGURATION_SET_AUTH`, `SES_CONFIGURATION_SET_SYSTEM`, `SES_TENANT_NAME_PLATFORM` (optional, E16), `SES_PLATFORM_IDENTITIES`, `COMM_AWS_PROFILE_SEND`, `COMM_AWS_PROFILE_EVENTS`, `SES_EVENTS_TOPIC_ARN`, `SES_EVENTS_QUEUE_URL`, `COMM_QUEUE_PREFIX`, `COMM_WORKER_CONCURRENCY`, `COMM_AUTH_RESERVED_RATE` (minimum messages/second), `COMM_AUTH_RESERVED_RATE_FRACTION`, `COMM_AUTH_RESERVED_DAILY_FRACTION`, `COMM_DB_POOL_MAX`, `COMM_DRAIN_TIMEOUT_MS`, `CRM_INTERNAL_BASE_URL`; secret file names `COMM_DATABASE_URL_FILE`, `COMM_REDIS_URL_FILE`, `COMM_SIGNING_KEYS_FILE` (JSON `{current:{id,secret},previous?:{id,secret}}`), and the standard AWS SDK `AWS_SHARED_CREDENTIALS_FILE` with profile names chosen per Q3.

- [ ] **Step 1: failing tests.**
  - `config.test.ts`: missing `CRM_INTERNAL_BASE_URL` fails boot with a message naming the variable but not printing any value; a secret file that is world-readable (mode `0o644`) is refused when `COMM_ENV=production`; `COMM_SES_SEND_MODE=live` parses but is not authorized by config alone (the SES guard in p1-3 decides); `COMM_DB_POOL_MAX=50` is clamped/refused above 5; `describeConfig()` contains no secret substring (generate random secrets, assert absent).
  - `log-redaction.test.ts`: logging an object containing `{ link: "https://x/reset-password?token=abc", html: "<p>", authorization: "Bearer x" }` outputs none of `abc`, `<p>`, `Bearer`; error stacks keep the error code but strip messages that contain an email address.
  - `health.test.ts`: with an injected failing SES/CRM checker, `/livez` is 200 and `/readyz` is 503 with `{"crm":false}`; with `COMM_SERVICE_ENABLED=false`, `/readyz` does not require SES.
  - `shutdown.test.ts`: SIGTERM stops new claims immediately, waits for an in-flight fake send to settle, and exits before the drain timeout; a send still running at the timeout is left for lease expiry (no outcome is invented).
  - `import-boundary.test.ts`: no file under `apps/communications/src` imports a specifier starting with `@/` or a relative path that leaves `apps/communications` except into `packages/communication-contracts`.
- [ ] **Step 2: run and see them fail.** `npx vitest run tests/communications-service` → modules not found.
- [ ] **Step 3: implementation.** As listed under Files. Keep `main.ts` small: build config, logger, pools, health server, then (only when the flags are on) the dispatcher and SQS loops that p1-2/p1-3 add. No provider call in this task.
- [ ] **Step 4: run and see them pass.** `npx vitest run tests/communications-service`.
- [ ] **Step 5: Verify.** `npx tsc --noEmit -p apps/communications/tsconfig.json` → 0 (after 1.3); `npm run lint:crm` → no errors.
- **Manual check (local, no network):** `COMM_ENV=development COMM_SERVICE_ENABLED=false PORT=18080 CRM_INTERNAL_BASE_URL=http://127.0.0.1:3000 COMM_DATABASE_URL_FILE=<path> COMM_REDIS_URL_FILE=<path> COMM_SIGNING_KEYS_FILE=<path> node_modules/.bin/tsx apps/communications/src/main.ts`, then `curl -s localhost:18080/livez` → 200; Ctrl-C exits cleanly with a "drained" log line and no secret in the output. Pass every variable inline on one line (zsh).

---

### Task P1-1.3: Build, lint, test, CI and env-documentation wiring (D01)

**Why:** The root `tsconfig.json` excludes `apps`, `npm run lint:crm` covers only `src tests scripts`, and `scripts/check-env-documented.js` scans only `src` and `scripts/worker.ts`. Without wiring, the service would be untyped, unlinted and its settings undocumented.

**Files:**
- Create: `apps/communications/tsconfig.json` (strict, `target ES2022`, `module esnext`, `moduleResolution bundler`, `noEmit`, `paths` for `@comm/contracts/*`; includes `apps/communications/src` and `packages/communication-contracts/src` only)
- Modify: `package.json` scripts: `"lint:crm": "eslint src tests scripts apps/communications packages/communication-contracts"`, add `"typecheck:comm": "tsc --noEmit -p apps/communications/tsconfig.json"`, add `"comm:service": "tsx apps/communications/src/main.ts"` (no dependency change)
- Modify: `eslint.config.mjs`: an override for `apps/communications/**` and `packages/communication-contracts/**` with `no-restricted-imports` forbidding `@/*`, `next`, `next/*`, `react`
- Modify: `scripts/check-env-documented.js`: also scan `apps/communications/src` against a new `deploy/vps/.env.communications.example`
- Create: `deploy/vps/.env.communications.example` (every non-secret setting above with a one-line note; secret file paths only, never values)
- Modify: `.github/workflows/ci.yml` (the repo's own workflow at `crm/crm/.github/workflows/ci.yml`): add `npm run typecheck:comm` after "Type check"
- Test: covered by 1.2's `import-boundary.test.ts` plus the commands below

**Interfaces:** Produces the `typecheck:comm` and `comm:service` scripts and the env example file. `vitest.config.ts` needs no change (`tests/**/*.test.ts` already includes `tests/communications-service/`).

- [ ] **Step 1: failing check.** Before the edits, `npm run env:check` passes but does not mention the service's settings; add one `process.env.COMM_ENV` read in `config.ts` (1.2) and confirm `env:check` still passes, which shows the gap.
- [ ] **Step 2: implementation.** As listed. Keep the env checker's existing behavior for the CRM file untouched.
- [ ] **Step 3: Verify.** `npm run env:check` → fails if a `COMM_*` setting is missing from `.env.communications.example`, passes when documented; `npm run typecheck:comm` → 0; `npm run lint:crm` → 0 errors, and an intentional `import "@/lib/db/query"` in a scratch service file is reported (then removed); `npm run lockfile:check` → unchanged.
- **Manual check:** none.

---

### Task P1-1.4: Migrations M-A and M-B: `comm` schema, `comm_service` role, append-only tables, nonce store (D01, G2 §3–§4, §8)

**Why:** G2 decision 1 (split model): the service sees only schema `comm`; CRM data goes through signed operations. P0-34 proved the shape in a fixture; P1 needs the real, reviewed migration. Replay protection needs a durable nonce store (G2 §8).

**Files:**
- Create: `migrations/<next>_comm_service_schema.sql` (M-A)
- Create: `migrations/<next+1>_comm_service_nonce.sql` (M-B)
- Modify: `scripts/db-migrate-local.js` only if needed so `grantAppRolePrivileges` keeps working; it grants on `public` only, so the CRM role's SELECT on `comm` must come from M-A itself
- Test: P1-1.5 (native), plus `tests/comm-schema-migration.test.ts` (static SQL review)

**Interfaces (M-A content):**
- `create schema if not exists comm` (owner: the migration admin).
- `comm_service` role created if absent: `NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT NOREPLICATION`, no memberships. LOGIN, password and `CONNECTION LIMIT` are set by the operator outside migrations ([p1-5](p1-5-aws-runbook.md) Step 7), so no secret ever sits in a migration file.
- `grant usage on schema comm to comm_service`; **no** grant on `public` (the role must not be able to name CRM tables); no `CREATE` anywhere.
- Tables (all `timestamptz`, text IDs like the rest of the schema):
  - `comm.attempt` (id, scope `TENANT|PLATFORM`, `tenantId` nullable only when scope = PLATFORM (check), `outboxId` or `platformIntentId` (exactly one, check), `claimId`, `claimGeneration`, `attemptNumber`, `providerAccount`, `providerRegion`, `configurationSet`, `correlationId`, `startedAt`); unique (`claimId`, `claimGeneration`, `attemptNumber`).
  - `comm.attempt_result` (id, `attemptId` unique FK, outcome `ACCEPTED|REJECTED|TRANSIENT|UNKNOWN_ACCEPTANCE`, `providerMessageId`, `errorCode` (stable, redacted), `retryAfterSeconds`, `finishedAt`).
  - `comm.provider_event_inbox` (id, source `SES_SQS`, `transportKey` (SNS MessageId), `eventFingerprint`, `providerAccount`, `providerRegion`, `configurationSet`, `providerMessageId`, `eventType`, `occurredAt`, `receivedAt`, `recipientHash`, `recipientDomain` (never a plaintext address), `isSimulator`, `tags` jsonb (only the CRM correlation tags), `redactedPayload` jsonb, `schemaVersion`); unique (`source`, `transportKey`) and unique (`source`, `eventFingerprint`).
  - `comm.service_heartbeat` (worker PK, `seenAt`, `queueAgesMs` jsonb).
- Foreign keys from `comm.attempt` to `public."CommunicationOutbox"(id)` and `public."PlatformMessageIntent"(id)` are added by M-D (p1-2) after that table exists; FK checks run as the table owner, so `comm_service` needs no right on `public`.
- `enable` + `force row level security` on every `comm` table; policies for `comm_service`: INSERT and SELECT only, plus UPDATE on its own heartbeat row. No UPDATE/DELETE on attempts, results or inbox.
- CRM read access: `grant usage on schema comm` and `grant select on all tables in schema comm` to the application role named in the runner's `DATABASE_URL` (today `crm_app`), through a policy that allows SELECT for that role. Record in the hardening-release notes (group 2) that the restricted CRM role will need the same grant.
- `lock_timeout = '5s'`, `statement_timeout = '30s'` at the top, like 0166.

**Interfaces (M-B content):** `public."CommServiceNonce"("keyId" text, nonce text, "expiresAt" timestamptz, primary key ("keyId", nonce))` with an index on `"expiresAt"`; no RLS tenant policy (platform operational table, documented like `JobDeadLetter`); only the CRM writes it.

- [ ] **Step 1: failing test.** `tests/comm-schema-migration.test.ts` reads the two SQL files and asserts: no `password`/`login` keywords for `comm_service`; no `grant … on schema public … comm_service`; every `create table comm.` is followed by `force row level security`; no `update`/`delete` policy for `comm_service` on attempt/result/inbox; both timeouts are set.
- [ ] **Step 2: run and see it fail.** `npx vitest run tests/comm-schema-migration.test.ts` → files missing.
- [ ] **Step 3: implementation.** Write the two migrations as specified.
- [ ] **Step 4: run and see it pass;** then apply to a disposable migrated database using the zsh-safe recipe in [P1_PLAN §9](P1_PLAN.md#9-test-and-tooling-rules-apply-to-every-task): `node scripts/db-migrate-local.js` prints `Applied` for both; running it again prints `Skipped`.
- [ ] **Step 5: Verify.** `npm run db:check-migrations` **against the disposable DB only** (inline `DATABASE_URL`/`DIRECT_DATABASE_URL`, empty `TENANT_DATABASE_URL`) → all applied; P1-1.5 harness → pass.
- **Manual check:** on the disposable DB, `\dn+ comm` shows the admin owner and `comm_service` USAGE only; `\dp comm.*` shows no UPDATE/DELETE for `comm_service` on intake tables.

---

### Task P1-1.5: Harness: G2 §7 role tests against the real migration (T01, G2 §7)

**Why:** P0-34's `scripts/lib/comm-service-role-check.ts` creates its own fixture schema. Once the real migration exists, the same denials must be proven against the migrated objects, connecting **as** the role, not through TypeScript guards.

**Files:**
- Modify: `scripts/lib/comm-service-role-check.ts`: when the migrated `comm` schema exists, use it (give the generated role LOGIN inside the disposable cluster only) instead of creating the fixture schema; keep the fixture path only for databases migrated before M-A
- Modify: `scripts/communications-p0-isolation-check.ts`: no new flag; the check stays in the default set
- Test: the harness itself

**Interfaces:** unchanged harness exit codes (0 pass, 1 setup/assertion failure, 2 reproduced blocker).

- [ ] **Step 1: failing check.** Run the focused harness after M-A exists but before this change: the role check creates a fixture `comm` schema that collides with the migrated one → exit 1. This is the expected failure.
- [ ] **Step 2: implementation.** Reuse the migrated tables. Keep every P0-34 denial (10 CRM tables including `User`, `PasswordResetToken`, `ApiKey`, `PlatformAdmin`, `CommunicationOutbox`, `AuditLog`, `Notification`; DomainEventOutbox insert; CREATE in public/comm; CREATE SCHEMA; ALTER of a comm table; sequence use; legacy helpers; SET ROLE; UPDATE/DELETE of intake rows). Add: UPDATE/DELETE on `comm.attempt_result` denied; SELECT on `public."CommServiceNonce"` and `public."PlatformMessageIntent"` denied (after M-D); insert into `comm.attempt` with an unknown intent id → 23503; duplicate `transportKey` → 23505; the CRM app role can SELECT every `comm` table. Record that `TEMP` is still available through the PUBLIC default (G2 §3) as an expected, documented result, not a pass.
- [ ] **Step 3: Verify.** Focused harness → exit 0; expanded ID-only → 0; historical → 2 for B07 only; generated DBs/roles `0:0` afterwards. Command (one line, zsh-safe): `PATH="/opt/homebrew/opt/postgresql@16/bin:$PATH" NODE_ENV=test LOCAL_POSTGRES_ADMIN_URL=postgresql://comm_admin@127.0.0.1:55432/postgres npx tsx scripts/communications-p0-isolation-check.ts --run --check-notification-ids`.
- **Manual check:** none.

---

### Task P1-1.6: Signed internal route wrapper, nonce store and signed `ping` route (G2 §5, T01)

**Why:** Every service → CRM operation must prove the caller is the service, fresh and unreplayed, before any CRM work. The voice-bot wrapper (`voiceBotServiceRoute` in `src/lib/server/voice-bot-route.ts`) is the existing pattern; the communications key, nonce and audience are separate (G2 decision 2).

**Files:**
- Create: `src/lib/server/comm-service-keys.ts` (reads `COMM_SERVICE_SIGNING_KEY_CURRENT` and `COMM_SERVICE_SIGNING_KEY_PREVIOUS`, format `<keyId>:<secret>`; refuses secrets under 32 characters; never logs values)
- Create: `src/lib/server/comm-service-nonce.ts` (`rememberCommNonce(keyId, nonce, expiresAt)`: `insert … on conflict do nothing returning 1` into `CommServiceNonce`; `purgeExpiredCommNonces(limit)`)
- Create: `src/lib/server/comm-service-route.ts` (`commServiceRoute(request, schema, handler)`: 404 unless `COMM_INTERNAL_API_ENABLED=true`; read the raw body (cap 256 KiB); `verifyCommRequest(header, {method, path, body}, keys, rememberCommNonce)`; any failure → 404 with no detail (like the voice-bot wrapper) and a redacted log line with the failure reason; parse JSON; validate with the contracts zod schema (400 on failure, issues trimmed); call the handler; responses `Cache-Control: no-store`)
- Create: `src/app/api/internal/communications/ping/route.ts` (POST; returns `{ contractVersion, serverTime }`)
- Modify: `src/lib/server/job-registry.ts` and `scripts/worker.ts`: recurring `communications.purgeServiceNonces` (operational, 5-minute repeat, bounded 1 000 rows)
- Modify: `deploy/vps/.env.example`: document `COMM_INTERNAL_API_ENABLED`, `COMM_SERVICE_SIGNING_KEY_CURRENT`, `COMM_SERVICE_SIGNING_KEY_PREVIOUS` (commented, with notes)
- Test (create): `tests/comm-service-route.test.ts`, `tests/comm-service-nonce.test.ts`; native check `scripts/lib/comm-service-route-check.ts` added to the harness

**Interfaces:**
- Consumes: `verifyCommRequest` (contracts), `queryOneAsSystem`/`executeAsSystem` from `@/lib/db/query` for the nonce table (platform operational table, CRM-only).
- Produces: `commServiceRoute`, `rememberCommNonce`, `purgeExpiredCommNonces`, the ping route, the purge job.

- [ ] **Step 1: failing tests.** `tests/comm-service-route.test.ts` (nonce store mocked, real crypto):
  - flag off → 404 even with a valid signature;
  - missing header, malformed header, unknown key id, timestamp 61 s old, tampered body, wrong path, wrong method → 404 each, and the handler is never called;
  - replayed nonce (store returns false) → 404;
  - previous key accepted during rotation; a key shorter than 32 characters is treated as not configured;
  - valid request with an extra field rejected by the strict schema → 400 without echoing values;
  - body over 256 KiB → 404 before verification work.
  `tests/comm-service-nonce.test.ts`: first insert true, second false; purge removes only expired rows.
  Native `comm-service-route-check.ts`: two concurrent requests with the same nonce → exactly one accepted (real PG16 unique key).
- [ ] **Step 2: run and see them fail.** `npx vitest run tests/comm-service-route.test.ts tests/comm-service-nonce.test.ts`.
- [ ] **Step 3: implementation.** As listed. The nonce is recorded only after the signature is valid (already how `verifyCommRequest` calls `rememberNonce`), so unauthenticated traffic cannot fill the table.
- [ ] **Step 4: run and see them pass;** focused harness → 0.
- [ ] **Step 5: Verify.** `npx tsc --noEmit -p .`; `npm run lint:crm`; `npm run env:check`; a static test asserts `deploy/vps/caddy/Caddyfile` still contains `respond /api/internal/* 404` (add to `tests/comm-service-route.test.ts`).
- **Manual check (local):** with web running locally, `COMM_INTERNAL_API_ENABLED` unset, `curl -i -X POST localhost:3000/api/internal/communications/ping` → 404. Set it and the key, sign a request with a tiny script using `signCommRequest` → 200 with `contractVersion`; replay the same header → 404.

---

### Task P1-1.7: Dockerfile, Compose service, comm Redis, networks and a separate deploy target (D01, spec §19)

**Why:** The service needs its own image and release target so CRM and website deploys do not restart it and it can roll back alone (spec §19, T29). Its queue Redis must be no-eviction and separate from the CRM's (engineering choice E9).

**Files:**
- Create: `apps/communications/Dockerfile`: `node:24-bookworm-slim`; deps stage `npm ci` from the root `package.json`/`package-lock.json`; runner copies only `node_modules`, `package.json`, `apps/communications`, `packages/communication-contracts`; non-root user; Debian security updates applied as in the root `Dockerfile`; npm/corepack removed; `CMD ["node_modules/.bin/tsx","apps/communications/src/main.ts"]`. Image size is large because it reuses the root dependency set; slimming is a later optimization, not a P1 requirement.
- Modify: `deploy/vps/docker-compose.yml`:
  - service `communications`: image `${COMM_IMAGE:-unnatify-comm}:${COMM_VERSION:-local}`, `build` with this Dockerfile, `restart: unless-stopped`, `init: true`, enumerated `environment:` (non-secret, from `.env.communications`; **not** the CRM's wholesale `.env`, following the F19 narrowing pattern), `secrets:` `comm_database_url`, `comm_redis_url`, `comm_signing_keys`, `comm_aws_credentials`, `expose: ["8080"]` (no `ports`), `mem_limit`/`cpus` from group 4 (spec placeholder 512m / 0.75), `stop_grace_period: 60s`, healthcheck `node -e "fetch('http://127.0.0.1:8080/livez')…"`, networks `data-pg`, `comm-net`, `comm-redis-net`; `depends_on` postgres and comm-redis healthy;
  - service `comm-redis`: `redis:7-alpine`, `command: ["redis-server","--appendonly","yes","--maxmemory","<group 4 value, placeholder 128mb>","--maxmemory-policy","noeviction","--requirepass","${COMM_REDIS_PASSWORD}"]`, own volume, network `comm-redis-net` only;
  - `web` joins `comm-net` (so the service reaches `http://web:3000` and nothing else of the CRM over HTTP);
  - top-level `secrets:` entries pointing to host files under a protected directory (path chosen by the operator, for example `/opt/unnatify-secrets/comm/*`, mode 0400, never in the repo);
  - networks `comm-net`, `comm-redis-net`; volume `comm-redis-data`.
- Create: `deploy/vps/scripts/deploy-communications.sh`: pulls/sets `COMM_VERSION`, runs `docker compose … up -d --no-deps --wait --wait-timeout 180 comm-redis communications`, reverts to the previous `COMM_VERSION` if health fails. It never touches `web`, `worker`, `unnatividya-*`, `voice-bot` or `caddy`, and runs no migration (migrations go through the CRM's `deploy.sh`).
- Modify: `deploy/vps/README.md`: one section on the new services, secret files and the separate deploy script
- Test (create): `tests/comm-compose-config.test.ts` (static YAML read with a minimal parser already available, or line assertions)

**Interfaces:** Produces the Compose services and the deploy script. Caddy is **unchanged** (no public route in P1).

- [ ] **Step 1: failing test.** `tests/comm-compose-config.test.ts` asserts: `communications` has no `ports:`; no `env_file: .env`; is not on `edge` or `data-redis`; `comm-redis` uses `noeviction` and is only on `comm-redis-net`; `deploy.sh` still targets only `web worker`; `deploy-communications.sh` mentions no other service name; the Caddyfile has no `communications` upstream.
- [ ] **Step 2: run and see it fail.**
- [ ] **Step 3: implementation.** As listed.
- [ ] **Step 4: run and see it pass.**
- [ ] **Step 5: Verify.** `npm test`; `docker compose -f deploy/vps/docker-compose.yml config --quiet` on a machine with Docker (not available in the local shell today; record as unrun if so); image build `docker build -f apps/communications/Dockerfile .` on CI or the VPS build host; record the digest.
- **Manual check (operator, during the release in [P1_PLAN §7](P1_PLAN.md#7-deploys-feature-flags-dark-launch-and-canary-spec-19)):** with `COMM_SERVICE_ENABLED=false`, `docker compose … ps communications` healthy; `docker compose … exec communications node -e "fetch('http://127.0.0.1:8080/readyz').then(r=>r.text()).then(console.log)"` shows `db:true, redis:true, crm:true`; `docker stats` shows the memory limit applied; the website and CRM containers were not restarted (their `Created` times unchanged).
