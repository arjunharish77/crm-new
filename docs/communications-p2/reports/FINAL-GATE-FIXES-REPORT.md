# Final-gate fixes: R1–R3 and the CI gaps (C1–C5)

**Run:** 15 December 2026, 00:50–01:40 IST. Node 24.24.0 (`/Users/arjunh/.npm/_npx/17533ff5f2b7389f/node_modules/node/bin`), PostgreSQL 16 from `/opt/homebrew/opt/postgresql@16/bin`, Redis 8. Work list: `FINAL-GATE-REPORT.md` §3 and §4.

**Verdict: PASS locally.** R1, R2 and R3 are fixed. The CI gaps C1–C5 are closed in `ci.yml` and the repo, and the CI-emulated `database` job is green end to end:

- smoke coverage 108/108: 103 in the loop and 5 in their own steps;
- production build;
- the app and worker start with a test-only keyring;
- API regression: 168 calls, 0 failures.

It is not CI-green on GitHub until the first real run, which this task can't trigger (§4).

**The owner must run `npm ci` once (move-aside form) before relying on local `node_modules`.** The lockfile now pins `unzipper` 0.12.5 (C4). Local `node_modules` still holds 0.10.14 until then:

```
cd /Users/arjunh/Documents/crm/crm && mv ../package.json ../package.json.hold; npm ci; mv ../package.json.hold ../package.json
```

CI runs `npm ci` itself, so CI needs nothing extra.

Rules kept: no git writes, no plain `npm install`/`npm ci` (only `npm run lockfile:update`), no AWS/VPS/Docker. `apps/unnatividya`, the LEDGERs and the HANDOFFs were not touched.

## 1. Product fixes

### R1: daily analytics rollups missed 00:00–00:30 IST

**Cause.** `recomputeHour()` recomputed the hourly bucket and only the local day holding the hour's **start**. In a +05:30 zone the 18:00 UTC hour is 23:30–00:30 IST, so its second half belongs to the next day, and that day was never recomputed. Reconciliation compared hourly rows only, so the gap was neither found nor repaired.

**Fix** (`src/lib/server/comm-analytics-scope.ts`, `src/lib/server/comm-analytics-rollups.ts`):

- `localDaysOverlappingHour(hour, zone)` (pure) returns every local date the UTC hour overlaps.
  - It samples the hour every 15 minutes and at its last millisecond. Every real offset is a multiple of 15 minutes, so half-hour (Kolkata), quarter-hour (Kathmandu) and DST zones are covered, including a clock that steps back across midnight.
  - It returns at most two dates.
- `recomputeHour()` recomputes **each** of those days whole from the sources.
  - Day boundaries come from PostgreSQL's own zone rules (`date::timestamp at time zone tz`), so DST days are 23 or 25 hours.
  - Day locks are taken in ascending date order, after the hour lock. Every caller uses the same lock order, so recomputes that share a day can't deadlock.
  - It now returns `{ rows, days }`.
- New `recomputeLocalDay(tenantId, day)` serves the repair path.
- **Backfill** goes through `recomputeHour`, so it now rebuilds every overlapped day.
- **Reconciliation** now also checks daily rows.
  - Which days: every local day the checked hours overlap, plus stored daily rows in the window for the workspace's current zone.
  - Each day is compared with a fresh computation of the whole day. Frozen days are skipped.
  - A mismatch is recorded in `CommunicationRollupReconciliation` with `metric = 'daily.<metric>'` and `bucketStart` = the local day's start (no migration needed), then the day is recomputed.
  - The summary gains `days`.
- Existing deployments: the nightly reconciliation (3 days) repairs recent gaps on its own. Older ones need a backfill run. Nothing is deployed with the bug yet as far as this tree shows.

**Tests:**

- `tests/comm-analytics-rollup-days.test.ts` (new, 9 tests):
  - Hours straddling local midnight in **Asia/Kolkata** (and Asia/Kathmandu), **Europe/London** (GMT, BST, both 2026 DST switches) and **America/New_York** (EST, EDT, both switches).
  - A whole-year property check at 5-minute samples in four zones: no day is ever missed, at most 2 days per hour, and exactly 365 straddling hours in half/quarter-hour zones vs 0 in whole-hour zones.
  - `recomputeHour` recomputes both IST days with the right windows and lock order.
  - Reconciliation finds and repairs a missing 00:00–00:30 IST day while every hourly row matches.
- `scripts/comm-analytics-smoke.ts` fixtures now queue the synthetic sends at **00:10 IST** (t3) and **00:25 IST** (t12), whatever the wall clock. The smoke is therefore deterministic and no longer flaky for half an hour each day. New assertions:
  - The 00:00–00:30 sends are counted on their own IST day.
  - A deleted daily bucket is found by reconciliation (`daily.*`), repaired, and the next run is clean.
- **Proof that the fixture catches R1:** with the old "day of the hour's start" rule put back temporarily (one-line change, reverted straight afterwards), the smoke **fails** at 01:17 IST, outside the old flaky window: `daily rollups (workspace time zone) reconcile too` (`gfix-comm-analytics-smoke-old-day-rule.log`). With the fix it passes (`gfix-comm-analytics-smoke.log`, fresh cluster on 55751, both RLS modes, leftover 0:0).

### R2: legacy campaign launch racing the worker

**Cause.** WP-3A made the legacy status update status-guarded and throwing.

- The loser of two concurrent launches (a request and the worker, or two requests) threw `CAMPAIGN_STATUS_CHANGED` in two places:
  - at start, when both saw APPROVED;
  - at completion (`RUNNING → COMPLETED`) after the winner had completed.
- Worse, a loser that read the campaign before the winner's start could still pass the same-status `RUNNING → RUNNING` no-op and **reset the winner's `launchState`**. That reset `afterId` and cleared the lease, so two runners worked at once. Only the unique recipient key kept people from being queued twice.

**Fix** (`src/lib/server/marketing-communications.ts`):

- `updateMarketingCampaignStatusForTenant(user, id, status, options?)` takes two launch-only options:
  - `launchState`: written in the **same** guarded UPDATE that moves the campaign to RUNNING;
  - `expect: { status, launchStartedAt }`: the status and the launch the caller read. The UPDATE is guarded on both (`status = $x and coalesce("launchState"->>'startedAt','') = $y`), and a mismatch before the write is `CAMPAIGN_STATUS_CHANGED`.
- Callers without options (the status route, the approval inbox) behave exactly as before.
- **WP-3A's guards are unchanged:** the transition table, the P3-Q3 self-approval refusal (and the database's 0186 trigger), the legacy email launch refusal, and the PAUSED → RUNNING clean-up.
- `launchMarketingCampaignForTenant` starts a launch with a single guarded write.
  - If it loses the race, it re-reads the campaign. If a **different** launch is now RUNNING or COMPLETED, it **joins** that launch: it continues under the lease, and the result carries `alreadyLaunched: true`. That is a success (HTTP 200), not a 409.
  - Anything else (paused, cancelled, edited) is still `CAMPAIGN_STATUS_CHANGED`.
  - `inProgress` is re-read when this request didn't finish the launch itself.
- `continueCampaignLaunch`: if `→ COMPLETED` loses to another runner of the same launch and the campaign **is** COMPLETED, that is a no-op. Anything else still throws.
- **Exactly-once queuing** is unchanged and now also asserted. The unique `(campaign, record, step)` slot and the per-recipient transaction are untouched.

**Tests:**

- `tests/marketing-campaign-transitions.test.ts` has 3 new tests: the guard refuses without writing; launch state and both guards sit in one UPDATE; a lost guarded update is `CAMPAIGN_STATUS_CHANGED`.
- `scripts/campaign-launch-atomic-smoke.ts` (exact name), concurrent section:
  - Both racing requests must succeed.
  - Between them they queue 30.
  - After the race: 30 recipient rows, 30 people, 30 messages, **0 recipients with more than one message**, campaign COMPLETED.
  - A launch after completion is refused as before.
  - The restart part now runs the worker twice **plus** a racing request.
  - It prints the race outcome, e.g. `[{"queued":30,"inProgress":false,"alreadyLaunched":false},{"queued":0,"inProgress":true,"alreadyLaunched":true}]`.
- Result: **PASS 4/4 alone** (17 checks each, `gfix-ci-campaign-launch-atomic-{1..4}.log`) plus the final CI loop.

### R3: demo seeder

`scripts/demo/growth.ts`:

- **Email campaigns follow P3 WP-3A.** New `legacyEmailCampaignsAllowed(tenantId)` asks `assertLegacyEmailLaunchAllowed`, which covers the email campaigns key and SES routing.
  - **Key on** (the demo turns on every built module): the two email campaigns are created as **Communications engine (COMM_V1) drafts** through `createCampaign`: "MBA Aug 2026 – last seats" and "New enquiry welcome email". The engine is broadcast only, so the old drip draft becomes one welcome email.
    - No legacy email campaign and no legacy email history is created.
    - If the engine's gates refuse (e.g. a platform switch is off), that part is skipped rather than failing the seed.
  - **Key off:** the legacy email campaigns and the finished send's history are kept as before. The history row is now recorded `approvalBasis = 'NO_POLICY'`.
- **Approvals follow P3-Q3/Q4.**
  - The WhatsApp campaign is approved **directly with no review requested** (DRAFT → APPROVED, recorded NO_POLICY), so no self-approval.
  - The SMS campaign requests a review and waits for another admin.
- **Nothing sends.** No campaign is RUNNING, SCHEDULED or VALIDATING; engine drafts have no version, snapshot or run; nothing is QUEUED. The safety audit still passes.
- `scripts/demo/people.ts`: the demo partner is no longer flagged `mustChangePassword`.
  - WP-10 made `createPartnerForTenant` mark an admin-chosen partner password as temporary, so the partner portal answered `PASSWORD_CHANGE_REQUIRED` and `demo-seed-smoke` failed after the campaign fix.
  - The demo's logins are shared by presenters for months, like the other five demo users (no expiry, MFA optional).
  - **Owner note:** this is demo tooling only; the product rule is unchanged.
- `scripts/demo-seed-smoke.ts` gains new checks:
  - legacy email campaigns only while the key is off;
  - engine email campaigns are drafts;
  - no self-approved campaign;
  - exactly one NO_POLICY approval;
  - nothing running, scheduled or validating;
  - nothing queued;
  - no temporary demo password.

  It now names the status when the partner route fails.
- **Result:**
  - `demo-seed-smoke` passes, 62 checks (`gfix-ci-demo-seed-smoke-3.log`).
  - `npm run demo:seed` passes on the disposable CI database: 4 campaigns, and the safety check passed (`gfix-ci-demo-seed.log`). The campaigns were 2 COMM_V1 email drafts, 1 legacy WhatsApp APPROVED (NO_POLICY) and 1 legacy SMS PENDING_APPROVAL.
  - Both pass again in the final CI loop.

## 2. CI fixes (`crm/crm/.github/workflows/ci.yml`)

The CRM repository's own workflow is `crm/crm/.github/workflows/ci.yml` (`crm/crm` is its own git repository). That is the file the gate read and the file changed here. The outer `crm/.github/workflows/ci.yml` belongs to the outer workspace repository and was not touched.

| Gap | Change |
|---|---|
| **C1** smoke loop | The loop skips exactly five smokes (`own_step` list) and runs every other `scripts/*-smoke.ts` as before. The five get their own steps, so every smoke still runs |
| **C1** port-guarded natives | New service **`postgres-iso`** (postgres:16-alpine, `5433:5432`). Step "Native smokes on their own cluster" runs credit-ledger, routing-rules, template-catalogue **and sent-snapshot** (its guard is 55600–55609, so it needed the same) one after another with `LOCAL_POSTGRES_ADMIN_URL=…:5433`, `CI_PG_PORT=5433`, `P3B_TREE_ROOT`, `P3J_SCRATCH`, `WPK_STORAGE_ROOT` in `$RUNNER_TEMP` |
| | `scripts/lib/ci-disposable-port.ts` (new): the four scripts accept a port outside their range **only** if `CI_PG_PORT` is set, `CI=true` **and** `GITHUB_ACTIONS=true`, and `CI_PG_PORT` equals the admin URL's port. Set anywhere else it throws; loopback and superuser checks are unchanged. 5 unit tests in `tests/ci-disposable-port.test.ts` |
| | **Why also a second cluster:** template-catalogue and sent-snapshot use the real `crm_*` role names, refuse a cluster that already has them, and harden the cluster. The job's main cluster has `crm_app` and `crm_ci`, so they can't share it. Each smoke drops its databases and roles at the end; the iso cluster was empty after all four ran |
| **C1** tenant branding | Step "Tenant branding smoke": `DATABASE_URL` = the owner login on `crm_ci`, `APP_URL=https://app.unnatify.com`, a temp `FILE_STORAGE_ROOT`. Normal mode, then restricted (`db-setup-tenant-role-local.js` creates a CI-only tenant runtime role, then `ENFORCE_TENANT_RLS=true`), as the branding handoff runs it |
| **C2** production start | Step "Test-only secret keyring" writes `$RUNNER_TEMP/ci-secret-keyring.json` (umask 077, then `chmod 0400`) and exports `SECRET_KEYRING_FILE` via `$GITHUB_ENV`. Contents: a fresh random current key `kci`, the key the development keyring derives from the CI test secret (`devkey`, so values the seed and smokes wrote stay readable), and the CI test secret as `legacyV1`. Generated per run, gone with the runner, never committed, never a real key |
| **C3** API regression | `MODEL_SCORING_ENABLED: "true"` on the API regression step **and** on "Start the app and the worker". The switch is read by the **server** (the 403s come from `/api/lead-scoring/self-learning/*`), so setting it only on the client step would not help. The seed ids already reach the regression through `ci-seed.ts` → `$GITHUB_ENV` |
| (build) | `NODE_OPTIONS=--max-old-space-size=8192` on the production build. The default heap ran out of memory on the gate machine; the runner has 16 GB |

### C4: `npm audit` (high: `unzipper` 0.10.14 via `exceljs`)

- **Advisory** GHSA-2756-j7rr-9464 (CVE-2026-59972):
  - Zip Slip in unzipper's `Extract` and `Open` directory extraction.
  - Affects `<= 0.12.4`; first patched version is **0.12.5**.
- **How exceljs 4.4.0 uses unzipper** (read in `node_modules/exceljs`): only `lib/stream/xlsx/workbook-reader.js` calls it, through `unzip.Parse({forceStream: true})`, `entry.path`, `entry.pipe`, `entry.autodrain()` and async iteration. It never uses `Extract` or `Open`.
  - The CRM only **writes** xlsx (`src/lib/server/exports.ts`, `workbook.xlsx.writeBuffer()`, JSZip/archiver). unzipper is only loaded with exceljs.
- **unzipper changelog 0.10.14 → 0.12.5** (GitHub release notes):
  - 0.11.2: removed polyfills for ancient Node; dropped `binary`; uses `pipeline`.
  - 0.12.0/0.12.1: `fstream` → `fs-extra`, `big-integer` → `node-int64`; empty folders now created on extract.
  - 0.12.2: zip64 fix, bluebird bump.
  - 0.12.3: types only.
  - Nothing changes `Parse`. The 0.12.5 source keeps `Parse` with `forceStream`, `entry.path`, `autodrain` and stream entries.
- **Change:**
  - `package.json` `overrides.exceljs.unzipper = "^0.12.5"`, next to the existing `uuid` override.
  - `npm run lockfile:update` changed only unzipper's subtree: `unzipper` 0.12.5, `bluebird` 3.4.7 → 3.7.2, plus `fs-extra`, `jsonfile`, `universalify`, `node-int64`. Removed: `big-integer`, `binary`, `buffers`, `chainsaw`, `buffer-indexof-polyfill`, `fstream`, `listenercount`, `mkdirp`, `rimraf@2`, `traverse` and unzipper's nested `readable-stream`. `check-lockfile.js` passes.
- **Verification:**
  - `npm audit --omit=dev --audit-level=high` on a copy of `package.json` + the new lock: **exit 0, no high or critical**. 5 moderate remain (glob via archiver/archiver-utils/zip-stream, used by exceljs's writer). They predate this release; the only offered fix is a breaking exceljs downgrade.
  - `tests/export-formats.test.ts` (xlsx export): 10/10.
  - exceljs 4.4.0 was run against a packed **unzipper 0.12.5** with its packed dependencies (scratchpad module tree, not an install). It loaded, wrote 500 rows, read them back with JSZip, and read them with the **streaming WorkbookReader** (the unzipper path): 501 rows each. The same check passes on the installed 0.10.14 (`gfix-unzipper-0125-check.log`).
  - There is no xlsx **import** in the CRM; imports are CSV.
- No audit exception was needed.

### C5: gitleaks

- **Why `.gitleaksignore` can't be used:** its fingerprints need the commit hash, which doesn't exist before the owner commits.
- **What changed:** `.gitleaks.toml` (it already existed with `useDefault`) gains **rule-level** `[[rules.allowlists]]` under `generic-api-key` and `aws-access-token`.
  - Every entry uses `condition = "AND"`: the **exact file path** (anchored regex) **and** the **exact matched value** (anchored regex on the secret) must both match.
  - No directory, glob or pattern allowlists.
  - Format: CI pins gitleaks **v8.24.3**. Its source (`config/config.go` at the tag) parses `[[rules.allowlists]]` with `condition`/`paths`/`regexes`, accepts `AND`, and merges a same-id user rule into the default rule (default regex kept, allowlists appended). Top-level `[[allowlists]]` needs v8.25, so it isn't used.
- **The findings: 22, all false positives.** The gate's 21, plus one the gate report itself added (it names the test's fake AWS key id):

| # | Rule | File:line | Value | Why it is a false positive |
|---|---|---|---|---|
| 1–8 | generic-api-key | `docs/ui-review-2026-12-14/source-inventory.json`:645, 662, 747, 750, 798, 852, 854, 1014 | 64-hex values | SHA-256 content hashes of source files (`auth-provider.tsx`, `use-module-access.ts`, …) in the UI review inventory |
| 9 | generic-api-key | `docs/runbooks/SECRET_KEYS.md`:401 | a two-word phrase | Prose in the rotation list: the words after "API keys," are matched as a key value |
| 10 | generic-api-key | `scripts/voice-bots-smoke.ts`:128 | `gsk_smoke_…` | Dummy Groq key in a smoke; the line changed (an extra argument), so it counts as added |
| 11–12 | generic-api-key | `tests/automation-engagement-routing.test.ts`:98, 102 | `wf.0123…` | Made-up idempotency key |
| 13 | generic-api-key | `tests/communications-service/events/helpers.ts`:127 | 40-hex prefix | Fake SNS subscription token in a test signer helper |
| 14 | generic-api-key | `tests/communications-service/helpers.ts`:12 | `dbPassw0rdNeverLogged` | Test DB password the redaction tests prove is never logged |
| 15–16 | aws-access-token | `tests/communications-service/log-redaction.test.ts`:31, 33 | `AKIAABCD…` (alphabet run) | Fake access key id fed to the log redactor |
| 17–18 | generic-api-key | `tests/inbound-webhook-secret-view.test.ts`:54, 55 | `0123…`/`fedc…` hex runs | Made-up current/previous webhook secrets |
| 19–20 | generic-api-key | `tests/telephony-secret-view.test.ts`:67, 68 | `whsec0123…`/`oldsec0123…` | Made-up signing secrets |
| 21 | aws-access-token | `docs/communications-p2/reports/FINAL-GATE-REPORT.md`:105 | same fake key id | The gate report names the test fixture |

(22 counts the duplicated groqKey line the gate listed twice: once as the removed line and once as the added one. Only the added line matters.)

- **Verification with local gitleaks 8.30.1:**
  - **Added lines** of the would-be commit (tracked diff vs HEAD + 856 untracked files), via `gitleaks stdin`: the same 22, mapped to file:line (`gfix-leaks-redacted-mapped.json`). stdin has no paths, so allowlists can't apply there.
  - **Git mode, as CI runs it:** a throwaway scratch repo with all 1,155 changed or untracked files at their repo paths, committed once, `gitleaks git` with the repo config: **all 22 allowlisted**. 4 findings remain: `docs/CRM_CREATE_API.md:98`, `scripts/api-regression-smoke.js:9`, `docs/phase-a/a1-auth.md:713` and `scripts/voice-bot-triggers-smoke.ts:62`.
    - These are **unchanged lines already in HEAD**. They showed up only because the scratch repo adds whole files.
    - They are not in the commit's added lines (the stdin scan doesn't list them), so CI's history scan sees them only in their original commits, where `.gitleaksignore` already covers them.
  - **Negative probe:** in the same scratch repo, a different fake secret in an allowlisted file (`tests/telephony-secret-view.test.ts`) and the allowlisted fake AWS id in another path (`docs/negative-probe.md`) were **both still reported**. The entries are value-and-path precise.
  - **Residual:** CI's v8.24.3 was not run (Docker not allowed, binary not downloaded). Compatibility rests on the v8.24.3 source reading above and the 8.30.1 run.

## 3. Re-run on one snapshot

- **Snapshot.** A fingerprint was taken after the last edit: sha256 over `git ls-files -co --exclude-standard` for src, tests, scripts, apps/communications, packages, migrations, db-bootstrap, deploy, package files, .github and the gitleaks files. Value: `f9b6dd21…73a5`. Every check below ran on that snapshot. The only later edit is a one-line **comment** rewording in `.gitleaks.toml`, made after the final run so the comment no longer quotes the runbook phrase. gitleaks was rerun after it (git mode: the 4 pre-existing findings only; the config parses). The fingerprint with that comment is `f6c54c11…cb4e`.
- **Commands and environment.** Everything ran from `crm/` on Node 24.
  - Disposable PG16 clusters lived under `…/scratchpad/gfix-*` with `listen_addresses=127.0.0.1`, `unix_socket_directories=''`, SCRAM and fsync off.
  - The developer database was never used.
  - The CI lane blanked **every** key of the developer `.env` and `../.env` (CI has none), not only the URLs. NODE_ENV stayed at the dotenv `development`; the build and start set `production`.
- **Logs:** `/private/tmp/claude-502/-Users-arjunh-Documents-crm/6ca1a686-6231-40d6-b1cd-827aaf09fe43/scratchpad/gfix-*.log` (below, `$L/`).

### Static and unit tests

| Check | Result | Log `$L/` |
|---|---|---|
| Lockfile (`node scripts/check-lockfile.js`) | PASS | `gfix-lockfile.log` |
| `npm run env:check` | PASS (70 CRM + 30 comm settings) | `gfix-envcheck.log` |
| `npx tsc --noEmit -p .` | PASS | `gfix-tsc.log` |
| `npm run typecheck:comm` | PASS | `gfix-typecheck-comm.log` |
| `npm run lint:crm` | PASS (0 problems) | `gfix-lint-crm.log` |
| Full vitest (`JWT_SECRET=ci-test… npx vitest run`) | **PASS: 572 files (564 passed, 8 skipped); 7,377 tests: 7,308 passed, 0 failed, 69 skipped.** 17 more tests than the gate (9 R1, 3 R2, 5 CI port guard); the skips are the same env-gated native suites | `gfix-vitest-full.log`, `.json` |
| `npm audit --omit=dev --audit-level=high` (copy of package.json + lock) | PASS (exit 0; 0 high/critical, 5 moderate that predate this release) | `gfix-npm-audit-after.log` |
| exceljs + unzipper 0.12.5 compatibility (write, JSZip read, streaming read) | PASS | `gfix-unzipper-0125-check.log` |
| gitleaks 8.30.1, git mode over the would-be commit, repo config | 22 new false positives allowlisted; 4 remaining are unchanged HEAD lines (covered in history by `.gitleaksignore`); negative probe still caught | `gfix-leaks-git.json`, `gfix-leaks-negative.json`, `gfix-leaks-redacted-mapped.json` |

### R1 / R2 / R3 native checks

| Check | Result | Log `$L/` |
|---|---|---|
| `comm-analytics-smoke.ts`, fresh cluster 55751, sends at 00:10/00:25 IST | **PASS**, both RLS modes, leftover 0:0 | `gfix-comm-analytics-smoke.log` |
| Same smoke with the old day rule put back temporarily | **FAILS** as R1 predicts (proves the fixture catches it at any wall-clock time); change reverted | `gfix-comm-analytics-smoke-old-day-rule.log` |
| `campaign-launch-atomic-smoke.ts` ×4 on the CI database | **PASS 4/4** (17 checks; loser `alreadyLaunched: true`; 30 people, 30 messages, 0 duplicates) | `gfix-ci-campaign-launch-atomic-{1..4}.log` |
| `demo-seed-smoke.ts` | **PASS** (62 checks) | `gfix-ci-demo-seed-smoke-3.log` |
| `npm run demo:seed` (disposable CI database) | **PASS** (4 campaigns, safety check passed) | `gfix-ci-demo-seed.log` |

### CI-emulated `database` job (the edited ci.yml, step by step) — `gfix-final-ci.sh`

Clusters: 55432 for `postgres`, 55433 for `postgres-iso`; Redis 6390. Every developer `.env` key was blanked.

| Step | Result | Log `$L/` |
|---|---|---|
| `db:setup:local`, `db:migrate:local`, `db:check-migrations` | PASS (204 migration files) | `gfix-final-ci-db-*.log` |
| `ci-seed.ts` | PASS (ids handed to the regression as `$GITHUB_ENV` would) | `gfix-final-ci-seed.log` |
| P0 isolation harness `--run --check-notification-ids` | PASS | `gfix-final-ci-p0-isolation.log` |
| Smoke loop (`scripts/*-smoke.ts`, the 5 own-step smokes skipped) | **103/103 PASS**, including `campaign-launch-atomic-smoke` (R2), `demo-seed-smoke` (R3) and `comm-analytics-smoke` (R1) | `gfix-final-ci-smoke-loop.txt`, `gfix-final-ci-smoke-*.log` |
| Own step on postgres-iso, `CI_PG_PORT`: credit ledger, routing rules, template catalogue, sent snapshots | **4/4 PASS** (each "PASS", leftover 0:0); iso cluster empty afterwards (0 dbs, 0 roles) | `gfix-final-ci-own-comm-*.log` |
| Own step: tenant branding, normal then restricted | **PASS** 26 checks (RLS=false), 27 checks (RLS=true); 0 storage files left | `gfix-final-ci-own-tenant-branding-*.log` |
| **Total smoke coverage** | **108/108** (103 + 4 + branding) | |
| Production build (`NODE_OPTIONS=--max-old-space-size=8192`) | PASS (178 s) | `gfix-final-ci-build.log` |
| Test-only keyring (same snippet as ci.yml) | file mode 0400 | summary |
| Start app + worker (`NODE_ENV=production`, `MODEL_SCORING_ENABLED=true`, `SECRET_KEYRING_FILE`) | **healthy**: database, redis and worker ok | `gfix-final-ci-health.json`, `gfix-final-ci-server.log` |
| API regression (`MODEL_SCORING_ENABLED=true`) | **PASS: 168 API calls, 0 failures**. `/api/lead-scoring/self-learning/*` answers 200. 2 skips, the same as the gate (platform admin without MFA; no telephony secret configured). The gate's log counted 170; the difference is in calls the script makes conditionally, not failures | `gfix-final-ci-api-regression.log` |

Summary file: `$L/gfix-final-summary.txt`.

**Cleanup.**

- All gfix clusters (ci, iso, analytics) and Redis 6390 were stopped, and their folders deleted.
- Also deleted:
  - the keyring file;
  - the gitleaks scratch repo and unredacted outputs;
  - the npm-audit copies;
  - the packed unzipper tree.
- Ports 554xx–559xx, 6390 and 3000 have no listeners.
- Only redacted logs and helper scripts remain under the scratchpad (`gfix-*`).

## 4. Not run, and limits

- Real GitHub Actions: nothing runs on GitHub from here.
  - The new `postgres-iso` service, `$RUNNER_TEMP` paths and `$GITHUB_ENV` export were emulated locally on 55432/55433/6390.
  - `CI_PG_PORT` was exercised with `CI=true GITHUB_ACTIONS=true` set by hand.
  - **Watch the first CI run** for the new steps.
- gitleaks v8.24.3 itself (see C5). Docker image, Trivy, voice-bot pytest and the website job: unchanged and not run, as in the gate.
- Local `node_modules` still has unzipper 0.10.14 until the owner's `npm ci`. The CI lane therefore ran the app with 0.10.14. The 0.12.5 behaviour was checked separately (C4).
- The LEDGER and HANDOFF files were not updated (not allowed in this task). The coordinator should record this outcome.

## 5. Files changed

- Product:
  - `src/lib/server/comm-analytics-scope.ts`
  - `src/lib/server/comm-analytics-rollups.ts`
  - `src/lib/server/marketing-communications.ts`
- Demo tooling:
  - `scripts/demo/growth.ts`
  - `scripts/demo/people.ts`
- Smokes and helpers:
  - `scripts/comm-analytics-smoke.ts`
  - `scripts/campaign-launch-atomic-smoke.ts`
  - `scripts/demo-seed-smoke.ts`
  - `scripts/lib/ci-disposable-port.ts` (new)
  - `scripts/comm-credit-ledger-smoke.ts`
  - `scripts/comm-routing-rules-smoke.ts`
  - `scripts/comm-template-catalogue-smoke.ts`
  - `scripts/comm-sent-snapshot-smoke.ts`
- Tests:
  - `tests/comm-analytics-rollup-days.test.ts` (new)
  - `tests/ci-disposable-port.test.ts` (new)
  - `tests/marketing-campaign-transitions.test.ts`
- CI and dependencies:
  - `.github/workflows/ci.yml`
  - `.gitleaks.toml`
  - `package.json`
  - `package-lock.json`
- This report.
