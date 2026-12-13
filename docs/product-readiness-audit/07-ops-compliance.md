# 07 · Operations, testing, release engineering and compliance audit

Repo: `/Users/arjunh/Documents/crm/crm` · Audited 2026-12-03 · Read-only (no git, DB, Docker or installs).
Scale assumption (from the owner): 10–50 paying workspaces, up to 500 users, a few million leads, campaigns to 50K+ recipients in the first 6–12 months. Education first (students, possibly minors) in India, plus general SMB; possibly abroad later.

Status: **complete.** Sections: 0 command results · 1 findings (ranked) · 2 prior findings status · 3 test-coverage map · 4 verified good.

---

## 0. Command results

| Command | Result | Duration |
|---|---|---|
| `npx vitest run` | **186 files, 2,244 tests, all passed**, 0 failed, 0 skipped. Fully mocked (`tests/setup.ts` unsets `REDIS_URL`; no DB). Warnings only: vitest config loaded as CJS; `vite-tsconfig-paths` redundant | 18.3 s (20 s wall) |
| `npx tsc --noEmit --incremental false` | **0 errors** | 31 s |
| `npx eslint src tests scripts` (lint:crm) | **0 errors, 0 warnings** | 77 s |
| `node scripts/check-env-documented.js` | Pass: "All 49 settings the code reads are documented in deploy/vps/.env.example" (scans `src/**` + `scripts/worker.ts` only; not other scripts, not the Python services, not the root `.env.example`) | <1 s |
| `node scripts/check-lockfile.js` | Pass: "package-lock.json matches package.json" | <1 s |
| `npm audit --omit=dev --json` | **23 vulnerable packages: 1 critical, 10 high, 11 moderate, 1 low** (965 prod deps). **CI's `npm audit --omit=dev --audit-level=high` step would fail today** | ~20 s |
| `npm outdated --json` | 50 packages behind; 13 a major behind (see below) | ~15 s |

### npm audit detail (production dependencies)

| Package | Severity | Direct? | Advisory (summary) | Fix |
|---|---|---|---|---|
| **next** 16.4.6 | **critical** | direct | Request smuggling in rewrites (GHSA-ggv3-7p47-pfv8), unbounded `next/image` disk-cache growth (GHSA-3x4c-7xq6-9pq8), postponed-resume buffering DoS, + more | **16.5.0** (same major) |
| postcss (via next) | high | transitive | XSS via unescaped `</style>`, file read via sourceMappingURL | via next 16.5.0 |
| sharp (via next) | high | transitive | libvips / libheif CVEs (CVE-2026-33327/33328/35590/35591) | via next 16.5.0 |
| brace-expansion, minimatch, picomatch, js-yaml, fast-uri, browserslist, serialize-javascript, source-map-js | high | transitive | ReDoS / DoS / host confusion / RCE in serialize-javascript (build-time) | `npm audit fix` (non-breaking) |
| bullmq 5.81.4 | moderate | direct | via `uuid` | 5.81.6+ |
| nodemailer 10.2.1 | moderate | direct | addressparser turns comment/display text into extra recipients (GHSA-8c8m-p3m8-cjg8 and sibling) | 10.6.3 |
| exceljs | moderate | direct | via `uuid` <11.1.1 | only a major downgrade (known, accepted in round 2) |
| ajv, fflate, glob, terser, terser-webpack-plugin, uuid, yaml, baseline-browser-mapping | moderate | transitive | DoS / info leak | `npm audit fix` |
| @babel/core | low | transitive | file read via sourceMappingURL | `npm audit fix` |

### npm outdated (majors behind)
`@hookform/resolvers` 5→7, `@tanstack/react-table` 8→9, `@types/node` 24→26, `@vitest/coverage-v8` 4→5, **`bullmq` 5→6**, `dotenv` 17→18, `framer-motion` 12→14, **`ioredis` 5→6**, `lucide-react` 0.563→1.86, `nanoid` 3→5, `react-day-picker` 9→10 (unused), **`typescript` 5.9→7.0**. Minor/patch: **next 16.4.6→16.5.0 (security)**, **nodemailer 10.2.1→10.6.3 (security)**, @sentry/* 11.21→11.23, pg 8.23.0→8.23.1, react 19.2.3→19.3.1, all Radix packages one minor behind. (`vitest` "latest" shows 3.2.7, a registry dist-tag oddity; 4.1.12 is current.)

### Python services
- `voice-bot/requirements.txt`: every package pinned, including transitive (resolved with a 2-week cool-off). Dev pins in `requirements-dev.txt`. Tested in CI (pytest) and image built. **No vulnerability scan** (no `pip-audit`, no Trivy on this image).
- `ml-service/requirements.txt`: only 10 top-level pins (fastapi 0.115.6, uvicorn 0.34.0, sentence-transformers 3.3.1, scikit-learn 1.6.0, pandas, numpy…); **transitive deps (torch, transformers, starlette…) unpinned**, no hashes, no tests, not built or scanned in CI, image runs **as root** with `build-essential` left in (`ml-service/Dockerfile`).

---

## 1. Findings (most severe first)

Severity scale: **Blocker** = must fix before selling; **High** = fix before or immediately after the first paying customers; **Medium** = within the first months; **Low** = hygiene.

### OPS-1 · Blocker · Backups never leave the server, aren't scheduled by anything in the repo, and uploaded files aren't backed up
- **Evidence:** `deploy/vps/scripts/backup-postgres.sh:4-12` (comment: off-host storage deliberately not done), `:16` (`BACKUP_DIR="$VPS_DIR/backups"`, same disk as the database volume), `:28-41` (encryption opt-in; unset = plaintext `.dump`), `:76-79` (14-day local retention); `docs/VPS_DEPLOYMENT.md:536-555` (cron line is a manual instruction; "Back up … off-VPS periodically" left to the operator). `deploy/vps/docker-compose.yml:58,92,133` — the `app-storage` volume (invoices, call recordings, voice-bot audio, application documents, privacy exports, case attachments) is backed up **only** by `backup-upgrade.sh:32`, a one-off pre-upgrade checkpoint that requires stopping the app. Redis (BullMQ queue state, `--appendonly yes`) and Caddy's certificate volume aren't backed up at all. `check-backup-age.sh` and `verify-backup-restore.sh` exist but nothing schedules them. Prior O3 was explicitly deferred.
- **Impact:** At 10–50 workspaces and millions of leads, one disk failure, VPS-provider incident, ransomware or `docker volume rm` loses every customer's data and all files permanently. RPO is undefined (possibly "everything"), RTO is undefined. A customer contract or DPDP "reasonable security safeguards" (s.8(5)) can't be met.
- **Fix:** Nightly encrypted (`BACKUP_ENCRYPTION_KEY` mandatory, or age/GPG to a public key) `pg_dump` **plus** a `restic`/`rclone` snapshot of the `app-storage` volume to an off-provider bucket in India (e.g. S3 ap-south-1, Backblaze, Wasabi) with object lock/versioning; 7 daily, 4 weekly, 12 monthly. Consider WAL archiving (pgBackRest/wal-g) for RPO ≤ 15 min. Schedule `check-backup-age.sh` with an alert, and a weekly `verify-backup-restore.sh` against a copy pulled **from the bucket**. Write down RPO/RTO targets (suggest RPO 1 h, RTO 4 h). Keep the encryption key outside the server (password manager).
- **Effort:** M

### OPS-2 · Blocker · Single VPS is a single point of failure, with no tested recovery path to a new host
- **Evidence:** `deploy/vps/docker-compose.yml` — every component (Postgres, Redis, web, worker, ml-service, voice-bot, website, Caddy) on one host, one replica each; no documented "rebuild on a new VPS from backups" procedure (`docs/VPS_DEPLOYMENT.md` Part 8 covers restore into the same server only). `ml-service` and `voice-bot` are built on the server (`docker-compose.yml:113-116,154-157`), so a new host also needs a full source checkout and build.
- **Impact:** Host loss = full outage of every customer until a new VPS is provisioned, configured, `.env` recreated, images rebuilt and data restored — none rehearsed. Deploys also cause a brief outage (OPS-6).
- **Fix:** (1) A written and rehearsed "new host from zero" runbook (target < 4 h) using off-server backups and published images. (2) Publish `voice-bot` and `ml-service` images from CI as well. (3) Move Postgres to a managed service in India (or a streaming replica on a second VPS) once revenue allows; at minimum keep `.env` and secrets in an off-server vault. (4) Provider-level snapshots of the VPS disk as an extra layer.
- **Effort:** M (runbook + image publishing), L (managed DB / replica)

### LEGAL-1 · Blocker · No notice, consent capture or consent proof at the point of collection (DPDP Act s.5–6)
- **Evidence:** Public form renderer and routes (`src/app/f/[slug]`, `src/app/public-form/[id]`, `src/app/api/public/forms/[identifier]`, `src/components/common/DynamicFormRenderer.tsx`) contain no consent checkbox, privacy-notice link or consent record — searched for `consent|privacy|terms`: no matches. Form submissions create leads but never write `CommunicationConsent`/`CommunicationConsentHistory`. The consent model (`migrations/0058_consent_privacy_governance.sql`) exists, but it is filled only manually (`src/lib/server/communications.ts:312-343`) or by the unsubscribe link. No "privacy policy / privacy notice" link anywhere in `src` (0 matches).
- **Impact:** DPDP requires an itemised notice and free, specific, informed, unambiguous consent with proof the Data Fiduciary can produce (s.6(10)); customers (the fiduciaries) can't comply using this product, and Unnatify as processor/SaaS will be asked for this in every education-sector procurement. Applies fully when the DPDP Rules' main obligations start (13 May 2027, per the project's own `docs/VOICE_BOT_PLAN.md:289`) — inside the first year of sales.
- **Fix:** Per-form "notice and consent" block: tenant privacy-notice URL (required setting), purpose text, per-purpose checkboxes (unticked), language choice (English + Hindi at least, s.5(3)); on submit write `CommunicationConsent` rows with source=FORM, form id, notice version, timestamp, IP/user-agent hash; show consent in the lead's consent card; export it in privacy exports.
- **Effort:** M

### LEGAL-2 · Blocker (education market) · No age capture or verifiable parental consent for children's data (DPDP s.9)
- **Evidence:** Searched `src`, `migrations`, `voice-bot/app` for `dateOfBirth|date_of_birth|dob|age|guardian|parental|under 18|minor`: no relevant matches (2 incidental). Leads, forms and the voice bot have no age or guardian fields, no "is the applicant under 18?" gate, and nothing blocks marketing or profiling (lead scoring, ML scoring, voice-bot calls) of minors.
- **Impact:** Students in class 11–12 enquiring about colleges are often under 18. DPDP s.9 requires verifiable consent of a parent/lawful guardian before processing a child's data and prohibits tracking, behavioural monitoring and targeted advertising directed at children; penalties go up to ₹200 crore for s.9 breaches. Automated lead scoring and AI voice-bot sales calls to a minor would be exactly the prohibited processing.
- **Fix:** Age/DOB or "I am 18 or older" + guardian fields on forms and leads; a `isMinor` flag that (a) requires a guardian-consent record (guardian contact, method, timestamp) before any outreach, (b) excludes the record from scoring, ML, marketing journeys and voice-bot dialling, (c) shows a banner on the record. Make the gate a tenant setting defaulted ON for education workspaces.
- **Effort:** M–L

### LEGAL-3 · High · Calling "quiet hours" are evaluated in the server's clock (UTC in the container), not India time
- **Evidence:** `src/lib/server/telephony-webhook.ts:41-49` — `isWithinQuietHours` uses `now.getHours()`; neither `Dockerfile` nor `deploy/vps/docker-compose.yml` sets `TZ` (searched: no match), so the container runs in UTC. Used by click-to-call (`src/lib/server/crm.ts:2343-2355`) and before every voice-bot dial (`src/lib/server/voice-bot-calls.ts:279-283`). Default window 21:00–09:00 (`:43-44`) therefore blocks **02:30–14:30 IST** and **allows calls 21:00–02:30 IST**. Quiet hours are also off unless the tenant enables them (`:42`). (Voice-bot calling hours themselves are correctly evaluated in the workspace zone, `voice-bot-calls.ts:66-77`, default 10:00–19:00 Mon–Sat.)
- **Impact:** Human click-to-call and any bot whose own window is wide can ring leads late at night, breaching TRAI TCCCPR calling-time norms and customer trust; the setting tells admins they're protected when they aren't.
- **Fix:** Evaluate in the workspace time zone (`getTenantTimeZone` + `zonedWallClockParts`, already used by the voice bot); default quiet hours ON (21:00–09:00) for new workspaces; add a unit test with a fixed UTC instant.
- **Effort:** S

### LEGAL-4 · High · Marketing email has no unsubscribe link or List-Unsubscribe header; hand-written SMTP client sends credentials in clear text and allows header injection
- **Evidence:** `src/lib/server/communications.ts:1066-1132` (`sendSmtpEmail`): raw socket SMTP; on port 587 with `secure=false` it uses `net.connect` (`:1078`) and **never issues STARTTLS**, then sends `AUTH PLAIN` with the password base64-encoded (`:1125`) — cleartext over the internet. The message (`:1115`) has only From/To/Subject/Content-Type: no `Date`, `Message-ID`, `MIME-Version`, **no `List-Unsubscribe`/`List-Unsubscribe-Post`**, no dot-stuffing of the body (a line starting with "." is corrupted; a line with a single "." ends DATA early) and no CR/LF stripping of `subject`/`recipient` (header injection). No code anywhere generates the `/unsubscribe/<outboxId>` link into outgoing messages (searched `unsubscribeUrl|/unsubscribe/` in `src/lib`, `src/app/api`: only the page itself references it). The §4.8 design in `docs/UI_UX_ROUND_2_PLAN.md` ("TLS required … List-Unsubscribe and one-click RFC 8058 … footer link") was never built.
- **Impact:** Gmail/Yahoo bulk-sender rules (≥5,000/day, which a 50K campaign is) require one-click unsubscribe — mail will be throttled or junked; CAN-SPAM/GDPR/DPDP withdrawal of consent must be as easy as giving it (DPDP s.6(4)); SMTP credentials of customers' mail accounts can be sniffed; malformed messages hurt deliverability.
- **Fix:** Replace with `nodemailer` (already a dependency; upgrade to ≥10.6.3) with `requireTLS: true`; add `List-Unsubscribe: <https://…/unsubscribe/<id>>, <mailto:…>` and `List-Unsubscribe-Post: List-Unsubscribe=One-Click` plus a mandatory footer link for marketing sends (and a POST endpoint that accepts the RFC 8058 body); HTML + text parts.
- **Effort:** M

### LEGAL-5 · High · No DLT (TRAI) support for SMS and no NCPR/DND scrubbing for calls or SMS
- **Evidence:** Searched `src`, `migrations` for `DLT|dltTemplate|dlt_template|entityId|principal entity|NCPR|TRAI`: no matches. SMS/WhatsApp go through a tenant-defined generic HTTP connector (`communications.ts:1037-1063`) with a free-form body template; templates have no DLT template ID, PE ID or header (sender ID) fields, and nothing checks content against a registered template. "DND" in the product is only the tenant's own suppression list (`migrations/0047_telephony_compliance.sql:1-13`); there's no check against the national NCPR/DND preference register for calls or promotional SMS.
- **Impact:** In India every commercial SMS must carry a registered DLT template id and header or operators drop it; promotional calls/SMS to NCPR-registered numbers without recorded consent attract TCCCPR penalties, and operators can disconnect the sender's numbers. Education counselling outreach (cold leads bought or from partners) is a high-risk pattern.
- **Fix:** DLT fields on SMS templates and sender identities (PE ID, template ID, header, category) passed to providers; block promotional SMS without them; a "consent source" requirement before promotional calls/SMS; optional NCPR scrub via an operator/aggregator API, cached per number with expiry; record the scrub result on the call/message.
- **Effort:** M–L

### LEGAL-6 · High · Right-to-erasure is incomplete, not atomic, and deletes the person's own opt-out proof
- **Evidence:** `src/lib/repositories/privacy-postgres.ts:179-280`. Not wrapped in a transaction (each `execute` stands alone). It never touches `TelephonyCallLog` (numbers, recording URLs, transcripts), `VoiceBotCall` (`phone`, no FK — `migrations/0145_voice_bot_calls.sql`), `VoiceBotSession.transcript` (`0143`), `Application`/`ApplicationDocument` (FK `on delete set null`, so student applications and documents survive), `Case`/case messages, `MarketingJourneyEnrollment`, `AssignmentLog`, `ScoringFeatureSnapshot`, `ImportJob.rows`, inbound webhook payloads, or **`AuditLog.before/after`, which hold full copies of the lead row** (`leads-postgres.ts:239-244`). It also deletes `CommunicationConsentHistory` and `CommunicationSuppression` for the person (`:233-237`), so a later re-import can be contacted again. Requests can only be raised by exact email (`:34-46`, first match only) — leads with only a phone number (common in India) can't be found, and duplicates are missed. The export bundle has the same gaps.
- **Impact:** DPDP s.12 erasure and s.11 access requests can't be answered truthfully; a "deleted" student's voice recordings, transcripts and application documents remain; deleting suppression is the opposite of what regulators expect.
- **Fix:** Build an inventory of every table/file holding personal data (a registry the privacy job iterates), run delete in one transaction with file deletion after commit, keep a hashed suppression entry (sha256 of normalised phone/email) after erasure, redact `AuditLog.before/after` for the subject, look up by email **or** phone across all non-merged duplicates, add a DB smoke test.
- **Effort:** M

### OPS-3 · High · No alerting for anything except application exceptions; unhealthy containers aren't restarted
- **Evidence:** Alerting relies on Sentry only (`src/lib/server/error-reporting.ts`, `scripts/worker.ts:297-300` failed jobs, `src/lib/db/query.ts:89` slow queries) and only when DSNs are set (optional; `settings-check.ts` only warns). No alert on: queue backlog / stalled worker (heartbeats are only shown in Platform › Failed jobs and `/api/health`), disk usage, DB size/connections, Redis memory, TLS expiry, backup age, uptime. No external uptime monitor configured (`docs/VPS_DEPLOYMENT.md:559-561` says "point an external uptime checker"). Compose `restart: unless-stopped` does **not** restart a container whose healthcheck is failing (no autoheal), so a hung web/worker stays hung until someone notices.
- **Impact:** At 50 workspaces a stuck worker silently stops campaigns, imports, voice-bot calls and scheduled reports; a full disk (unbounded Docker logs, backups on the same disk, recordings) takes everything down without warning.
- **Fix:** External uptime check (Better Stack/UptimeRobot/Healthchecks.io) on `/api/health` and on a worker heartbeat URL; node_exporter + cAdvisor + postgres_exporter → Grafana Cloud free tier or Netdata with alert rules (disk > 80%, queue waiting > N for 10 min, heartbeat stale, DB connections > 80%, cert < 14 days, backup age > 26 h); Sentry alert rules routed to email/Slack/WhatsApp; an `autoheal` sidecar or `healthcheck`-aware restart. Make Sentry DSNs required in production.
- **Effort:** M

### OPS-4 · High · CI is red today: a critical Next.js advisory and nine high transitive advisories
> **Withdrawn after verification (2026-12-03):** the audit above ran inside `crm/`, where npm resolves the outer workspace lockfile (old `next@16.1.6`). `npm audit --omit=dev --package-lock-only` against a standalone copy of `crm/package.json` and `crm/package-lock.json` (what CI audits) reports **0 vulnerabilities**; `crm` locks `next@16.4.6`, outside the advisory range `<=16.4.4`. CI is not red for this reason. Keep upgrading `next` routinely.
- **Evidence:** `npm audit` above; `.github/workflows/ci.yml` security job runs `npm audit --omit=dev --audit-level=high`, which fails on these. `next` 16.4.6 has GHSA-ggv3-7p47-pfv8 (request smuggling in rewrites) and GHSA-3x4c-7xq6-9pq8 (`next/image` disk-cache growth — a disk-fill DoS on the single VPS); `sharp`/libvips CVEs process user-supplied images.
- **Impact:** Exploitable DoS on the shared host; the image `needs: [security]`, so no image can be published while red (deploys blocked or done by bypassing CI).
- **Fix:** `next@16.5.0` + `eslint-config-next@16.5.0`, `npm audit fix` for transitive ones, `nodemailer@10.6.3`, `bullmq` patch; regenerate the lockfile with `npm run lockfile:update`; add Dependabot/Renovate with a weekly schedule so this doesn't accumulate.
- **Effort:** S

### OPS-5 · High · Deploys run migrations against the live database with no backup step and no lock timeout
- **Evidence:** `deploy/vps/scripts/deploy.sh:56-59` runs `db-migrate-local.js --upgrade` with the old version still serving; no `backup-postgres.sh` call before it (O3 deferred, `docs/UI_UX_ROUND_2_PLAN.md` §8.3 O4 "No backup step"). `scripts/db-migrate-local.js:87-98` runs each file in a transaction (good) but sets no `lock_timeout`/`statement_timeout`; migrations such as `0137_wave1_indexes.sql` build indexes non-concurrently inside the transaction (blocks writes on Lead/Opportunity/Task). Rollback (`rollback.sh:3-4`) assumes "migrations only add" — true for 0120–0147 (checked: no `drop`/`rename`/`set not null`), but nothing enforces it.
- **Impact:** With millions of leads, a non-concurrent index build or `alter table` can block writes for minutes (users see timeouts); a bad data migration has no fast restore point.
- **Fix:** In `deploy.sh`, take a `pg_dump` (or provider snapshot) before migrating; `set lock_timeout = '5s'` in the runner with retry; `create index concurrently` (outside a transaction) for large tables; a CI lint that fails on `drop`/`rename`/`not null` without an explicit expand/contract marker.
- **Effort:** S–M

### OPS-6 · Medium · Deploys cause downtime and the web server exits without draining requests
- **Evidence:** `deploy.sh:61-62` recreates the single `web` container (`docs/VPS_DEPLOYMENT.md:506-507` "brief interruption"); `src/instrumentation.ts:24-39` handles SIGTERM by closing the DB pool and calling `process.exit(0)` (`:34`) immediately, so in-flight requests fail with a closed pool instead of finishing. Long-lived SSE notification streams and voice-bot WebSockets (Caddy → voice-bot) are cut on each voice-bot rebuild.
- **Impact:** Every deploy drops requests and live calls; at 500 users deploys during business hours become visible incidents.
- **Fix:** Let Next's server close first (stop accepting, wait up to ~20 s, then close the pool); two web replicas behind Caddy (`lb_policy`, health-checked upstreams) and a rolling `up --no-deps --scale web=2` style swap; deploy voice-bot only when no calls are active (it knows its sessions).
- **Effort:** M

### OPS-7 · Medium · No resource limits, unbounded logs by default, Postgres untuned for the expected size
- **Evidence:** `deploy/vps/docker-compose.yml` has no `mem_limit`/`cpus`/`deploy.resources` and no `logging:` options on any service; log rotation is a manual daemon-level step in `docs/VPS_DEPLOYMENT.md:518-531`. Postgres runs the stock `postgres:16-alpine` config (no `shared_buffers`, `work_mem`, `max_connections`, `effective_cache_size`, autovacuum tuning). Pools: web and worker each `DATABASE_POOL_MAX=20` (`deploy/vps/.env.example:33`), plus a tenant pool of the same size and a realtime pool of 3 (`src/lib/db/pool.ts:28-58`), plus ml-service and website — can approach Postgres's default `max_connections=100`. Redis has no `maxmemory`.
- **Impact:** One runaway export, ML training or voice-bot model can OOM-kill Postgres (the kernel picks the biggest process); logs can fill the disk; connection exhaustion under campaign load.
- **Fix:** Per-service memory limits (Postgres reserved first), `logging: {driver: json-file, options: {max-size: 10m, max-file: "5"}}` in the compose file itself, a `postgres.conf` sized to the VPS (pgtune), PgBouncer if pools grow, Redis `maxmemory` with `noeviction` (BullMQ needs it) and an alert.
- **Effort:** S–M

### TEST-1 · Medium · Browser tests never run in CI, and 124 fixed waits make them flaky; no coverage measurement
- **Evidence:** 59 `scripts/ui-*.cjs` Playwright scripts — none invoked by `.github/workflows/ci.yml` (only the website's browser suites run there). 124 `waitForTimeout/setTimeout` calls across them; they write screenshots into `ui-audit-2026-09/` and need a pre-made `CRM_AUDIT_AUTH_STATE`. `vitest.config.ts` has no coverage config although `@vitest/coverage-v8` is installed; no npm script runs it.
- **Impact:** UI regressions in sign-in, lead create, campaign send, voice-bot builder reach production unnoticed; no signal on which server modules are untested.
- **Fix:** A small Playwright suite (~10 journeys: sign-in + MFA, create lead, import CSV, send campaign to a sink, click-to-call blocked by quiet hours, privacy export, report filter, voice-bot test call with stand-ins) using `expect` auto-waiting, run in the CI database job against the started app; `vitest --coverage` with per-directory thresholds for `src/lib/server` and `src/lib/repositories` (start at today's number, ratchet up).
- **Effort:** M

### TEST-2 · Medium · Unit tests are mock-heavy; several high-risk paths have no real-database test
- **Evidence:** 134 of 186 test files use `vi.mock`, typically mocking `@/lib/db/query` and asserting call order of mocked queries (e.g. `tests/privacy.test.ts:1-50`), so they don't exercise SQL. No test references `PayoutDispute`/`payout-disputes` at all; privacy delete/export only mocked (no smoke); SCIM unit only; field permissions unit only. No load/performance test exists for the target scale (millions of leads, 50K-recipient campaigns), and no security test suite beyond CodeQL/gitleaks.
- **Fix:** DB smoke tests for privacy delete/export (assert no row in any personal-data table remains), payout disputes, SCIM provisioning, and quiet-hours/suppression at dial time; a k6 or autocannon script seeding 2–3 M leads and a 50K campaign, run before launch and on major releases.
- **Effort:** M

---


### LEGAL-7 · High · Calls are recorded, and AI bots speak, with no disclosure; recordings and transcripts kept forever by default
- **Evidence:** `src/lib/server/plivo.ts:193-199` — `<Record startOnDialAnswer="true" maxLength="14400">` starts recording when the lead answers, with no `<Speak>`/`<Play>` announcement before it. Voice bot: `src/lib/voice-bot-config.ts:115` `keepAudio` defaults to `true`; `docs/VOICE_BOT_PLAN.md:18` decision 8 "Fully editable per bot, no required notice"; the bot's opening line is free text, so nothing guarantees the caller hears that they are talking to an AI and being recorded. Retention: `telephony-webhook.ts` `computeRecordingExpiresAt` — no `recordingRetentionDays` = "keep indefinitely"; tenant data-retention policies are opt-in (`src/lib/repositories/retention-postgres.ts:100-128`, nothing applies when unset) and don't cover recordings, voice-bot transcripts or application documents.
- **Impact:** Recording personal conversations without notice is a DPDP notice/consent gap (and illegal without consent in GDPR jurisdictions); undisclosed AI callers are a reputational and regulatory risk (TRAI and consumer-protection scrutiny of AI telemarketing). Indefinite retention breaches DPDP s.8(7) (erase when the purpose is served).
- **Fix:** A mandatory, non-removable disclosure prompt (Hindi/English, tenant can reword but not remove) played before `<Record>` and as the voice bot's first line ("This is an automated assistant from X; this call is recorded"); a "do not record" option when the caller objects; default retention (e.g. recordings 90 days, transcripts 1 year) applied to new workspaces; retention jobs for voice-bot audio/transcripts.
- **Effort:** S–M

### LEGAL-8 · High · Public website-visit endpoint reveals whether an email is a lead in a workspace and lets anyone write activities
- **Evidence:** `src/app/api/tracking/page-visit/route.ts:5-13` — unauthenticated POST, no rate limit (`src/proxy.ts:21` exempts nothing here but applies no limiter either), takes `tenantId` + `email` or `leadId`; `ingestWebsiteVisitForTenant` (`src/lib/server/crm.ts`) answers `{tracked:false, reason:"NO_MATCHING_LEAD"}` vs `tracked:true`. Tenant ids are public in the embed snippet (`src/app/api/tracking/script/route.ts:3-6`). The tracking script identifies visitors by `?email=` in page URLs (`script/route.ts:9-12`), putting emails into customers' web-server logs, analytics and `Referer` headers, and there is no consent hook for the tracking.
- **Impact:** Membership-inference on personal data (e.g. "is this student a lead of college X?"), spam activity injection into any lead's timeline, and tracking of identified individuals without cookie/tracking consent (GDPR/ePrivacy if sold abroad; DPDP purpose limitation).
- **Fix:** Sign tracking payloads (per-workspace key, or a signed per-email token in the marketing link instead of the raw email), return the same response whether or not a lead matched, rate-limit per IP and tenant, and document that customers must load the script only after their site's consent banner.
- **Effort:** S–M

### LEGAL-9 · High · No breach-response capability or CERT-In-compliant logging
- **Evidence:** No incident or breach runbook in `docs/` or `deploy/` (searched `breach|incident response|CERT-In|Data Protection Board`: only UI/plan documents). Caddy has no `log` directive (`deploy/vps/caddy/Caddyfile`), so there are no HTTP access logs; container logs are local and rotation is optional (`docs/VPS_DEPLOYMENT.md:518-531`); nothing ships logs off-host or keeps them 180 days; no NTP note.
- **Impact:** CERT-In Directions (April 2022) require reporting specified cyber incidents within 6 hours and keeping ICT logs for 180 days in India; DPDP s.8(6) + Rules require notifying the Data Protection Board and each affected person. Without access logs and retained app logs, the scope of a breach can't be determined, so every customer must be presumed affected.
- **Fix:** Caddy JSON access logs (IP, path, status, request id; no query strings with PII), log shipping to an India-region store with 180-day retention (e.g. Grafana Loki / Better Stack / S3), chrony/NTP on the host, and a 1-page breach runbook (who decides, CERT-In form, DPB notice, customer notice template, evidence preservation).
- **Effort:** M

### LEGAL-10 · Medium · Suppression and opt-out matching is exact-string, so many opted-out people can still be contacted; "unsubscribe from all" skips phone
- **Evidence:** `src/lib/server/communications.ts:608-617` (`address = $3`, case-sensitive, unnormalised) and `:757-764` (`isPhoneSuppressed`, exact match); `suppressPhoneNumberForTenant` only strips spaces (`:778`). `+91 98765 43210`, `09876543210` and `9876543210` are three different numbers to the check; `John@X.com` ≠ `john@x.com`. The voice bot's own stop list uses normalised digits (`voice-bot-calls.ts:278`), the general list doesn't. Unsubscribe "ALL" opts out of EMAIL/WHATSAPP/SMS only (`src/app/api/public/unsubscribe/[outboxId]/route.ts:63`), not PHONE calls. Opt-out is per lead record, so a duplicate lead for the same person isn't covered.
- **Impact:** Messages and calls reach people who opted out — the most common source of complaints and DLT/TRAI penalties.
- **Fix:** Store and compare normalised addresses (E.164 for phones via the existing `plivo.normalizePhone`, lower-cased emails), backfill, and also check suppression by address on every send/dial; include PHONE in "unsubscribe from all".
- **Effort:** S

### LEGAL-11 · Medium · WhatsApp and promotional sends default to allowed unless someone opted out
- **Evidence:** `src/lib/server/communications.ts:823-827` blocks only when suppressed or `OPTED_OUT`; nothing requires an `OPTED_IN` record for WhatsApp or promotional SMS/email (searched `OPTED_IN` gating: only the consent upsert). The §4.8 design ("WhatsApp marketing requires an opt-in record") wasn't built.
- **Impact:** Meta's WhatsApp Business policy requires prior opt-in for business-initiated messages; numbers get quality-rated down or banned. DPDP consent for marketing must be affirmative.
- **Fix:** Per-channel "requires opt-in" setting (ON for WhatsApp and for promotional category), consent captured by forms (LEGAL-1) satisfying it.
- **Effort:** S

### LEGAL-12 · Medium · Personal data goes to US LLM and speech providers with no sub-processor disclosure, DPA or tenant control
- **Evidence:** `src/lib/server/ai-assistant.ts:188` (Groq), `src/lib/server/voice-providers.ts:142,149,556,600` (Groq, Anthropic), voice bot STT/TTS (Google global endpoint, Azure Central India) — `docs/VOICE_BOT_PLAN.md:253` acknowledges "Data leaving India". No privacy policy, terms of service, DPA template or sub-processor list exists for the SaaS itself (searched `src` for `privacy policy|terms of`: none; no LICENSE/legal docs in repo). The login page and public forms link to nothing.
- **Impact:** DPDP permits transfers except to notified countries, but customers (fiduciaries) must disclose them and need a processor contract with Unnatify; GDPR customers would need SCCs and a transfer assessment. Enterprise/education procurement will ask for all of these.
- **Fix:** Publish Terms, Privacy Policy, DPA and a sub-processor list (hosting provider, Sentry (US), Groq, Anthropic, Google, Azure, Plivo, email/SMS providers); per-workspace switches to disable AI features or restrict to India-region providers; link Terms/Privacy from sign-in.
- **Effort:** M (mostly legal drafting)

### LEGAL-13 · Medium · Audit trail is mutable and holds copies of personal data
- **Evidence:** `AuditLog` (`db-bootstrap/base-schema.sql:400-413`) has an unused `hash` column; the app's own DB role updates rows (`src/lib/server/audit-review.ts:50,60`, `leads-postgres.ts:264`) and the retention job deletes them (`retention-postgres.ts:117-118`). No trigger or grant prevents UPDATE/DELETE. `createAuditLog` stores full `before`/`after` rows (`leads-postgres.ts:239-244`). `CommunicationConsentHistory` is described as append-only (`migrations/0058_consent_privacy_governance.sql:22-26`) but nothing enforces it, and privacy delete deletes it.
- **Impact:** An attacker or insider with app-level DB access can rewrite history; consent proof isn't tamper-evident.
- **Fix:** Revoke UPDATE/DELETE on `AuditLog`/`CommunicationConsentHistory` from the app role (move review flags to a side table), hash-chain rows (fill `hash`), store diffs of non-personal fields only or redact on erasure.
- **Effort:** M

### OPS-8 · Medium · Structured logging covers only API 500s; error text can carry personal data to logs and Sentry
- **Evidence:** `logEvent` is used in 2 files (`src/lib/server/logger.ts`, `src/lib/server/http.ts:279`); 61 raw `console.*` calls across 40 files in `src`; the worker writes its own JSON lines (`scripts/worker.ts:353`). `errorDetail` logs `error.message` (`logger.ts:24-26`) and `reportError` sends exceptions unscrubbed (`error-reporting.ts:56-62`) — Postgres unique-violation and provider errors include emails/phone numbers. `scrubEvent` removes request data but not exception messages. Sentry is US-hosted (cross-border, see LEGAL-12).
- **Fix:** Route all server logs through `logEvent`; add a PII redaction pass (emails, phone numbers, tokens) in `errorDetail` and Sentry `beforeSend` on `exception.values[].value` and `message`; consider Sentry's EU region or self-hosted if a customer requires it.
- **Effort:** S–M

### OPS-9 · Medium · Images: development dependencies in production, partial scanning, root Python container
- **Evidence:** `Dockerfile:47` copies the full `node_modules` from the `deps` stage (local install is 871 MB vs 55 MB standalone) over the standalone output because the worker runs TypeScript with `tsx` (`docker-compose.yml:90`) — prior Q6 still open. Trivy gates only `CRITICAL` with a fix (`.github/workflows/ci.yml` image job); `voice-bot` image built but not scanned; `ml-service` not built or scanned in CI, runs as root, keeps `build-essential`, Python 3.11 (`ml-service/Dockerfile`). Image tags are `sha-<7>` + `latest`; no SBOM or signature.
- **Fix:** Bundle the worker (esbuild/tsup) and copy only production deps; scan all three images at HIGH+; non-root and multi-stage for ml-service; generate an SBOM (`syft`) and sign images (cosign) — buyers increasingly ask for SBOMs.
- **Effort:** M

### OPS-10 · Medium · No staging environment, no release versioning or changelog; image publishing off by default
- **Evidence:** No staging compose/env or promotion step (searched `staging`: only "restore on a staging VPS" advice). Version = `0.1.0` in `package.json`, no `CHANGELOG`, no tags/release notes; deploy by commit SHA. Image publish needs repo variable `PUBLISH_IMAGE=true` (`ci.yml` header and publish step), otherwise the documented `deploy.sh` flow has nothing to pull. Branch protection / required checks can't be verified from the repo. CodeQL needs GitHub Advanced Security on a private repo (`codeql.yml` comment) — may never have run. Roughly 6 weeks of waves (0–3, Plivo, voice bot) are uncommitted per the plan docs, so CI hasn't validated the code now running in production.
- **Fix:** A staging stack (second compose project on a small VPS) deployed automatically from `main`, production promoted by tag; semantic versions + generated release notes; require the CI jobs on `main`; commit and push the pending waves so CI covers them.
- **Effort:** M

### OPS-11 · Medium · Secrets: plaintext `.env` on the host, no rotation path for the encryption key
- **Evidence:** All secrets in `deploy/vps/.env` (template `deploy/vps/.env.example`); `backup-upgrade.sh:21` copies it in clear into the checkpoint directory. `MARKETPLACE_SECRET_ENCRYPTION_KEY` must never change (`deploy/vps/.env.example` comment; `docs/VPS_DEPLOYMENT.md:623-624`): no key-version prefix or re-encrypt script (searched `secret-encryption.ts` for `version|rotate`: none), so prior O1's rotation part was not done. Production example sets `AUTH_DEBUG`/`NEXT_PUBLIC_API_DEBUG=false` (good) but nothing stops them being `true` in production (`settings-check.ts` doesn't check).
- **Fix:** Keep a sealed copy of `.env` in a password manager/secret store; `chmod 600`; key-versioned ciphertext (`v1:`), a re-encrypt script and a documented rotation; refuse `AUTH_DEBUG=true` when `NODE_ENV=production`.
- **Effort:** S–M

### OPS-12 · Low · Edge proxy has no request-size limits or edge rate limits; health endpoint is public
- **Evidence:** `deploy/vps/caddy/Caddyfile:10-48` — no `request_body { max_size }`, no rate limiting (app-level limits exist for sign-in, forms and monitoring only), no access log. `/api/health` (`src/app/api/health/route.ts`) exposes database/Redis/worker status and version publicly.
- **Fix:** `request_body max_size 30MB` (attachments are capped at 25 MB), Caddy rate-limit module or a simple fail2ban jail on 429/401 floods, keep the public health minimal (status only) and full detail behind the platform-admin route.
- **Effort:** S

### OPS-13 · Medium · Unencrypted copy of the old production data on the developer machine
- **Evidence:** `db-dumps/supabase-data.sql` (6.7 MB, July 2026, mode 644): inserts for `Lead` (536), `Activity` (1,053), `Opportunity` (531), `AuditLog` (89) and more; 586 lines containing email addresses (values not printed). Git-ignored (`.gitignore:29`) and Docker-ignored, so it isn't shipped — but it is an unmanaged personal-data copy. The root `.env` (Aug 2026) and `.env.local` are also on disk (ignored by git).
- **Impact:** A lost or compromised laptop is a reportable breach under DPDP.
- **Fix:** Delete it if the data is real (or move it into an encrypted volume); use the seed script for local data.
- **Effort:** S

### TEST-3 · Low · ml-service has no tests; Python services' security not tested
- **Evidence:** `ml-service/` has no test directory; not in CI. `voice-bot/tests` (7 files) run in CI; the end-to-end test skips on Linux ("needs macOS speech", `ci.yml` voice-bot job).
- **Fix:** A minimal pytest for `/health`, auth rejection and scoring on a fixture; add `pip-audit` to CI for both services.
- **Effort:** S

### DOC-1 · Medium · README describes a different product (Supabase, Vercel, "no worker, no Redis")
- **Evidence:** `README.md:3-37` — "intended for direct Vercel deployment", "Supabase as the backend", "no worker", "no Redis", Supabase env vars. Actual stack: self-hosted Next.js + Postgres + Redis/BullMQ worker + two Python services on a VPS.
- **Fix:** Rewrite: what it is, architecture diagram, local setup (`db:setup:local`, `db:migrate:local`, `worker`), tests, deploy pointer, doc index.
- **Effort:** S

### DOC-2 · Medium · Documented restore commands fail
- **Evidence:** `restore-postgres.sh:13-20` requires two arguments (backup and target database) and refuses the production name, but `docs/VPS_DEPLOYMENT.md:460,553` and `deploy/vps/README.md:48,114` show one-argument invocations. `deploy/vps/README.md:38` still says `up -d --build` (build on server) instead of `deploy.sh`.
- **Impact:** The command fails during a real incident, when it matters most.
- **Fix:** Correct the examples; one DR runbook (OPS-2) as the single source.
- **Effort:** S

### DOC-3 · Low · Stale statements in the deployment guide
- **Evidence:** `docs/VPS_DEPLOYMENT.md:607-616` says the `token` cookie is `httpOnly: false` (it is `httpOnly: true` in `src/app/api/auth/login/route.ts:261` and the other auth routes); `:625` "Consider Sentry" (Sentry is integrated); `:589` rate limits "fail open if Redis is unreachable" (S9 changed this to an in-process fallback); `:566` "Logs are one JSON object per line" (only API errors are, OPS-8). `docs/UI_UX_ROUND_2_PLAN.md:838` says Node 20 / npm 10.8.2, but `.nvmrc` is 24, `package.json` `engines.npm` is `>=11 <12`, `packageManager` is still `npm@10.8.2`, and `scripts/update-lockfile.sh:12` uses npm 11.19.1. Root `.env.example` still lists Supabase variables and the removed `WEBHOOK_SIGNING_SECRET`, and lacks the O1 keys, Sentry and voice-bot settings (only `deploy/vps/.env.example` is checked by CI).
- **Fix:** Update the guide; set `packageManager` to `npm@11.19.1`; trim the root `.env.example` to local-dev settings or generate it from the VPS template.
- **Effort:** S

### DOC-4 · Low · Repo clutter and missing legal/licence files (prior Q4)
- **Evidence:** 41 Markdown files at the root (`00_ROADMAP.md` … `35_*.md`, `LEADSQUARED_GAP_CHECKLIST.md` 872 KB, `SCHEMA.md`), plus `handoff_v2/`, `crm-audit-bundle*/`, `ui-audit-2026-09/`, `apps/unnatividya` plan docs; code comments carry 233 "gap checklist", 223 "WPnn", 240 "decision N", 78 "Fnn fix" references (prior Q3). No `LICENSE`/proprietary notice and no third-party notices file. Licence check of production npm deps: libvips (LGPL-3.0, dynamically linked via sharp, acceptable), `jszip` (MIT or GPL-3.0, choose MIT), `buffers` and `png-js` with no declared licence — nothing blocking. Voice/ML models: multilingual-e5-small (MIT), all-MiniLM-L6-v2 (Apache-2.0), Pipecat (BSD-2); Piper voices were correctly dropped as non-commercial (`docs/VOICE_BOT_PLAN.md:39`). Fonts: none bundled (no `next/font`).
- **Fix:** Move plans to `docs/archive/`, keep README + `docs/architecture.md` + runbooks; add a proprietary `LICENSE` and a generated `THIRD_PARTY_NOTICES` (e.g. `license-checker`).
- **Effort:** S

### DOC-5 · Low · Unused dependencies remain (prior Q5)
- **Evidence:** No imports of `js-cookie`, `jwt-decode`, `radix-ui`, `react-colorful`, `react-day-picker` in `src`/`scripts`; `date-fns` used in one file; `next.config.ts:74-81` still transpiles six `@mui/*` packages that aren't dependencies.
- **Fix:** Remove; add `knip` to CI.
- **Effort:** S

---

## 2. Prior findings status (docs/UI_UX_ROUND_2_PLAN.md §7.9)

| ID | Prior finding | Status today | Evidence |
|---|---|---|---|
| O1 | Encryption key fell back to `JWT_SECRET` | **PARTLY** — fallback removed and both keys required in production (`src/lib/server/settings-check.ts` REQUIRED_SETTINGS); key versioning and re-encrypt script not done, so the key can never be rotated (OPS-11) | `settings-check.ts:16-24`, `secret-encryption.ts` (no version prefix) |
| O2 | Settings not checked at start-up | **FIXED** — web and worker exit in production on missing/invalid required settings; CI checks 49/49 are documented. Gap: only `src/**` + `worker.ts` are scanned | `src/instrumentation.ts:13-14`, `scripts/worker.ts:404`, `scripts/check-env-documented.js` |
| O3 | Backups not scheduled, on-server only, no files | **STILL OPEN** (deliberately deferred) — now a **Blocker** at the stated scale (OPS-1) | `backup-postgres.sh:4-12` |
| O4 | Deploy built on server, rollback = rebuild | **FIXED with caveats** — image deploy, health-gated revert, `rollback.sh`; but publishing is off unless `PUBLISH_IMAGE=true`, no pre-migration backup (OPS-5), voice-bot and ml-service still built on server | `deploy.sh`, `rollback.sh`, `ci.yml` image job |
| O5 | Monitoring console-only | **PARTLY** — request ids, Sentry (scrubbed), `/api/health` with DB/Redis/worker, worker healthcheck, failed-job and slow-query reports. Still missing: structured logging beyond API 500s (OPS-8), alerting on backlog/disk/certs/backups, uptime monitor, autoheal (OPS-3) | `proxy.ts:52-73`, `system-health.ts`, `docker-compose.yml:98-104` |
| O6 | CI gaps | **FIXED** (gitleaks full history, CodeQL, Trivy, lockfile, `npm audit` at high, DB job) — but **failing now** on audit (OPS-4); Trivy only CRITICAL and only the CRM image; CodeQL may not run on a private repo; required checks not verifiable | `.github/workflows/ci.yml`, `codeql.yml` |
| O7 | Two lockfiles drift | **FIXED** (guard + regeneration script pass today); minor inconsistency `packageManager npm@10.8.2` vs engines npm 11 (DOC-3) | `scripts/check-lockfile.js` |
| T1 | DB smoke tests never in CI | **FIXED** — all 65 `scripts/*-smoke.ts` + the 181-call API regression run in the CI database job | `ci.yml` database job |
| T2 | High-risk code without real tests | **PARTLY** — record sharing and merge now have smoke coverage (`report-sharing-smoke.ts`, 2 smoke files touching `mergedIntoId`); still none for payout disputes, privacy delete/export (mocked only), SCIM, field permissions (unit only) (TEST-2) | `tests/`, `scripts/*-smoke.ts` |
| T3 | No browser suite in CI; fixed waits | **STILL OPEN** — 59 scripts, 124 fixed waits, none in CI (TEST-1) | `scripts/ui-*.cjs` |
| T4 | No coverage | **STILL OPEN** — `@vitest/coverage-v8` installed, not configured or run | `vitest.config.ts` |
| Q2 | Very large server files | **STILL OPEN** (not re-measured in depth; `crm.ts` still hosts click-to-call, widgets, website visits) | `src/lib/server/crm.ts` |
| Q3 | Process references in comments | **STILL OPEN** — 233 "gap checklist", 223 "WPnn", 240 "decision N", 78 "Fnn fix", 59 "Round-2 plan" | grep counts |
| Q4 | 39 plan docs at root, old folders | **STILL OPEN** — now 41 root `.md` files (DOC-4) | `ls *.md` |
| Q5 | Unused libraries | **STILL OPEN** — same five unused (DOC-5) | `package.json:79-97` |
| Q6 | Image ships dev dependencies | **STILL OPEN** (OPS-9) | `Dockerfile:47` |
| Q7 | TypeScript could be stricter | **STILL OPEN** — `strict: true` but no `noUncheckedIndexedAccess`; ~1,900 `any` annotations/casts in `src` | `tsconfig.json:7` |

---

## 3. Test-coverage map

Counts: **186 unit test files** (`tests/*.test.ts`, 2,244 tests, 134 files mock the DB), **65 real-DB smoke scripts** (`scripts/*-smoke.ts`, run in CI), **1 API regression** (`scripts/api-regression-smoke.js`, 181 calls, run in CI against the built app), **59 browser scripts** (`scripts/ui-*.cjs`, **not** in CI), **voice-bot pytest** (7 files, in CI), **ml-service: none**.

| Area | Unit (mocked) | DB smoke | Browser (manual) | Gaps |
|---|---|---|---|---|
| Auth, sessions, MFA, API keys, password policy, impersonation, bootstrap | yes (auth, sessions, mfa, totp, api-keys, password-policy, impersonate-route, bootstrap-token…) | session-revocation, forgot-password, partner-password, access-hardening | auth-provisioning, personal-security | — |
| Tenancy / isolation / modules | tenant-isolation, tenant-context, db-query-tenant-rls, module-access, module-entitlements | tenant-provisioning, tenant-suspend-audit, module-* (5), usage-limits | module-*, platform-tenant-modules | RLS not enforced in prod (`ENFORCE_TENANT_RLS` unset) |
| Leads, opportunities, tasks, activities, stages | leads-crud, leads-postgres, opportunities-postgres, tasks, activities-postgres, lead-atomic-writes | stages, lead-statuses, tasks-scope, tasks-page, activity-scope, opportunity-bulk-delete, custom-fields, jsonb-lists | record-editors, detail-* | merge/unmerge only indirectly |
| Reports, dashboards, metrics | many (inbuilt-reports, report-*, dashboard-*, metrics, pivot-query) | report-scope, report-sharing, report-drafts, report-sweeps, dashboard-drafts | reports, advanced-reports | no load test at millions of rows |
| Imports / exports | export-*, import-governance, exports-audit-logging | — (recovery covered in unit) | — | no DB test of large imports |
| Marketing, communications, journeys | communications, marketing-journeys, marketing-campaign-transitions, webhook-outbox | campaign-drafts, audience-batches, journey-exit, unsubscribe, template-approval, snippet-expansion | marketing | **no test of the SMTP sender, unsubscribe header/link, suppression normalisation** |
| Telephony / Plivo / call centre | telephony-*, plivo-connector, plivo-webhook-route, click-to-call, call-* | plivo, my-call-campaigns, call-queue-access | — | **no quiet-hours time-zone test** (LEGAL-3) |
| Voice bots | voice-bot-config, voice-bot-service | voice-bots, -sessions, -calls, -triggers, -knowledge, -dashboard | — | pytest e2e skipped on Linux |
| Privacy, retention, consent | privacy (mocked), retention, unsubscribe-mask | retention, unsubscribe | retention | **privacy delete/export never against a real DB** |
| Partners, payouts, commission | partners*, payout-concurrency, payout-cycles, commission-* | payout-queues, smart-view-tasks-payouts | partner-payout-admin, dashboard-payout | **payout disputes: no tests at all** |
| Applications (education) | application-* (4) | application-* (7) | application-* (5) | — |
| Marketplace / integrations / SCIM | marketplace-* (6), scim, inbound-webhooks | — | platform-marketplace, integrations-settings | SCIM and inbound webhooks no DB test |
| Worker / jobs | job-registry, job-dead-letter, job-fairness, housekeeping | (worker started in CI) | — | no test that a stalled job alerts |
| Infra scripts (deploy, backup, restore) | — | — | — | **none** (bash, untested in CI; `verify-backup-restore.sh` never scheduled) |
| ml-service | — | — | — | **none** |

Quality notes: unit tests mostly assert mocked query sequences (e.g. `tests/privacy.test.ts`), so SQL errors surface only in smoke tests; smoke tests have only 2 files with sleeps (good); browser scripts depend on fixed waits and saved auth state; test data cleanup: smoke tests create temporary tenants (e.g. `report-scope-smoke.ts`), CI uses a throwaway DB. No load, soak or security (DAST) testing exists.

---

## 4. Verified good

- **Tests and static checks are green:** 2,244/2,244 unit tests in 18 s, `tsc` clean, `eslint src tests scripts` clean, lockfile and settings checks pass.
- **CI is broad:** lockfile, settings documented, types, lint, unit tests, fresh-DB migrations + migration ledger check, seeded demo workspace, all 65 DB smoke tests, production build, app+worker started, API regression, gitleaks over full history (`--redact`), `npm audit`, Docker build + Trivy, CodeQL weekly, voice-bot pytest + image build. Actions pinned to major versions; `permissions: contents: read` by default.
- **Migration runner is careful:** per-file transactions, checksum ledger refusing edited migrations, advisory lock against concurrent runs, `--upgrade` refuses to bootstrap over a live DB (`scripts/db-migrate-local.js:36-181`). Migrations 0120–0147 are additive (no drop/rename/not-null found).
- **Deploy script** pulls an immutable `sha-` image, migrates, health-gates and reverts automatically (`deploy/vps/scripts/deploy.sh`).
- **Restore safety:** `restore-postgres.sh` refuses the production DB without an explicit override; `verify-backup-restore.sh` restores into a disposable DB and sanity-checks counts.
- **Container hardening:** web/worker run as uid 1001 (`Dockerfile:36-50`), npm/corepack removed, OS packages upgraded at build; voice-bot runs as uid 10001; Postgres/Redis/ml-service not published to the host; network segmentation per service (`docker-compose.yml:286-316`); per-service env narrowing; Redis password + AOF; healthchecks on every service; `/api/internal/*` blocked at Caddy.
- **Start-up settings validation** with clear messages; debug flags false in the production template.
- **Sentry setup is privacy-conscious:** no cookies/headers/bodies/query strings/IP/console breadcrumbs, user as id, browser events relayed through a project-locked tunnel (`src/app/api/monitoring/route.ts`).
- **Request ids** on every API request (`src/proxy.ts:52-73`) carried into logs and Sentry.
- **Security headers** (CSP, frame-ancestors, HSTS, nosniff, Permissions-Policy) at both Caddy and Next; embeddable form pages scoped separately.
- **Graceful worker shutdown** waits for in-flight jobs (`scripts/worker.ts:451-464`); worker refuses to start if registry and processors disagree.
- **Consent/suppression foundations exist:** per-channel consent with lawful basis and history table, suppression lists incl. PHONE, compliance gate before click-to-call and every voice-bot dial, voice-bot stop list on "don't call me", calling windows/holidays/daily limits in the workspace time zone, unsubscribe page with masked recipient and journey exit, privacy export/delete requests with audit entries, impersonation blocked for privacy delete.
- **Dependency pinning:** npm lockfile guarded; voice-bot fully pinned with a 2-week cool-off; voice/ML model licences reviewed and the non-commercial Piper voice removed.
- **Secrets hygiene in repo:** `.env*`, `db-dumps/`, `storage/`, backups and deploy history git-ignored and docker-ignored; gitleaks allow-list is fingerprint-based and documented.

---

## 5. Suggested launch order

1. **Week 1 (S):** OPS-4 (Next 16.5.0 + audit fix), LEGAL-3 (quiet hours TZ + default on), LEGAL-10 (normalised suppression), DOC-2 (restore commands), OPS-13 (dump).
2. **Weeks 1–3 (M):** OPS-1 + OPS-2 (off-server encrypted backups of DB and files, scheduled checks, rehearsed new-host restore), OPS-3 (uptime + infra alerts), OPS-5 (pre-migration backup, lock timeout), LEGAL-4 (nodemailer with TLS + one-click unsubscribe), LEGAL-8 (tracking endpoint).
3. **Before the first education customer (M–L):** LEGAL-1 (form notice + consent proof), LEGAL-2 (minors and guardian consent), LEGAL-7 (recording/AI disclosure + default retention), LEGAL-6 (complete erasure), LEGAL-12 (Terms/Privacy/DPA/sub-processors), LEGAL-9 (breach runbook + 180-day logs).
4. **Before campaigns at 50K and SMS in India:** LEGAL-5 (DLT + NCPR), LEGAL-11 (opt-in for WhatsApp/promotional), TEST-2 load test.
5. **Ongoing:** OPS-6–12, TEST-1/3, LEGAL-13, DOC-1/3/4/5.

_Report complete._
