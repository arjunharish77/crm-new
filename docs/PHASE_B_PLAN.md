# Phase B: operate safely, implementation plan

> **Status (2026-12-13):** all owner decisions D1–D11 answered and recorded below. **Awaiting the owner's "start phase B"** before any code.

> **For agentic workers:** use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to carry out this plan task by task. Steps use checkbox (`- [ ]`) syntax. **Never write to git** (no add, commit, stash, reset, checkout, restore, `git mv` or `git rm`): the owner commits once at the end. Use plain `mv`/`rm`.

**Goal:** make the platform safe to trust with customer data before go-live:
- the data survives losing the server;
- someone is told when things break;
- the database is sized and locked down;
- deploys can't corrupt or lock the database;
- the legal and DPDP basics are in place: terms, privacy policy, DPA, a notice and consent on forms, a recording notice, real erasure.

**Architecture:**
- Small, testable pieces added to what already exists. No new framework, no new npm dependency, no new public endpoint.
- Host cron scripts in `deploy/vps/scripts/` do the operations work. Node CLIs in `scripts/ops/` reuse the app's code and the AWS SDK that is already installed.
- An external monitor receives heartbeats, so alerts don't depend on the server being alive.
- App changes follow phase A's patterns: transaction-safe writes, real-database smokes, admin-only settings.

**Tech stack:**
- the app: Next.js 16.4, Node 24, PostgreSQL 16 (production), `pg`, BullMQ/Redis, vitest, `tsx` smokes, `@aws-sdk/client-s3` 3.1179.0 (already in `package.json`);
- on the host: Docker Compose, `age` (installed on the host with apt), bash.

**Spec and inputs:**
- [PRODUCT_READINESS_AUDIT.md](PRODUCT_READINESS_AUDIT.md) §3.4, §8 (phase B row) and §10 (Q3, Q6), with findings in [product-readiness-audit/07-ops-compliance.md](product-readiness-audit/07-ops-compliance.md), [05-admin-saas.md](product-readiness-audit/05-admin-saas.md), [02-backend.md](product-readiness-audit/02-backend.md) (BE-21, BE-25) and [01-security.md](product-readiness-audit/01-security.md) (SEC-14).
- [phase-a/HANDOFF.md](phase-a/HANDOFF.md) §5 (deploy checklist), §6a (phase B scope) and §6b (go-live minimum).
- [communications-phase-0/AGENT_HANDOFF.md](communications-phase-0/AGENT_HANDOFF.md) §1 and §8, and [G2_SERVICE_PRINCIPAL_DESIGN.md](communications-phase-0/G2_SERVICE_PRINCIPAL_DESIGN.md).

**Status (2026-12-13):** plan written; **no code changed.** The decisions in §6 have not been asked yet. Building starts only after the owner approves the plan ("start phase B").

**Every finding was re-checked against the current code** (2026-12-13, after phase A, the P-block, telephony T1–T18 and Communications P0-36). Each section file opens with a table of what is still true, what phase A or Communications already fixed (with file evidence), and what is new.

## Owner decisions already made (recorded; don't re-ask)

| Decision | Source |
|---|---|
| Encrypted nightly backups of the database **and** uploaded files to S3-compatible storage in India, with 30-day retention and a **weekly automatic restore test** | audit §10 Q3, 2026-12-03 |
| **Provider: AWS S3 Mumbai (ap-south-1)**, in the same AWS account as Communications' SES. **Separate buckets and keys for backups and for app files.** The app-file S3 driver exists (`src/lib/storage/s3-storage.ts`) | 2026-12-12, Communications P0-35/P0-36 |
| **`crm_app` (superuser + BYPASSRLS on the VPS) moves to a restricted login in its own hardening release before customer go-live**, after off-server backups and a tested restore exist. Revoke PUBLIC `TEMP` then | 2026-12-12, G2 design §9 decision 3 |
| Go-live waits for Communications spec phases **P0–P3**. Phase B is needed before customer data is trusted to the platform | 2026-12-12, phase A HANDOFF §6b |
| Launch on the current VPS: 4 CPU, 15 GiB, no swap, about 193 GB disk; Docker Compose with CRM web and worker, the independent website, the voice bot, ML, Caddy, PostgreSQL 16 and Redis. 2–3 customers at launch | audit §10 Q6; Communications handoff §6 |
| **No live customer tenants yet:** no customer communications or legacy-data transitions are needed | standing rule |
| The voice bot is off for every workspace and isn't offered at launch | audit §10 Q8 |
| Stop web and worker during a migration deploy | phase A HANDOFF §5 |

---

## Global constraints

- **Out of scope:** `apps/unnatividya` (the independent website) and the outer `crm-saas` folder. Phase B only **adds a memory limit and log rotation** to the website's compose service (B2-2) and **reads** its database in the nightly dump (B1-2, unchanged behaviour). Nothing else about the website changes.
- **Never run plain `npm install` in `crm/`.** Phase B adds **no npm dependency**. `age` is a host package installed by apt.
- **Files owned by the Communications stream are not edited:** `scripts/lib/*`, `src/lib/server/communications.ts`, `src/lib/storage/s3-storage.ts`, the API-key, SCIM, auth/password and module-switch code, and the worker core. Where phase B needs something nearby, it adds a new module (for example `src/lib/server/form-consent.ts`) or records a coordination note.
- **Line numbers in the section files may be out of date.** Find code by function name, and read the current file before editing.
- **Searching:** use `/usr/bin/grep`.
- **UI** follows [`27_UI_DESIGN_STANDARD.md`](../27_UI_DESIGN_STANDARD.md). Check every screen at 1440 px and 390 px, in light and dark.
- **Use Node 24** (`nvm use`; `.nvmrc`). Check `node --version` and `psql --version` before running checks. This machine has defaulted to Node 23 and psql 14 before.
- **Shell scripts** must be bash and run on macOS's bash 3.2 for the tests: no `mapfile`, associative arrays or `${var,,}`. Script tests use stub binaries (`tests/helpers/shell-stubs.ts`, created in B1-2), so no Docker, AWS or real server is needed.

### Disposable-database recipe (every test that touches a database)

**Tests never use the normal development database.** Each run creates a throwaway database, migrates it and drops it. Every variable is passed **explicitly on the command line**. The scripts load `.env.local` and `.env` through dotenv for any variable you leave unset, so **set every variable they read, using an empty value where needed**. The shell is zsh: don't put several `KEY=value` pairs in one string and expand it. zsh doesn't word-split, so the whole string becomes one argument.

```zsh
node --version                       # v24.x
ADMIN_URL="postgresql://$USER@localhost:5432/postgres"      # a local superuser on loopback
DB_NAME="phaseb_$(date +%s)"
DB_URL="postgresql://$USER@localhost:5432/$DB_NAME"
psql "$ADMIN_URL" -v ON_ERROR_STOP=1 -c "create database \"$DB_NAME\""

DATABASE_URL="$DB_URL" DIRECT_DATABASE_URL="$DB_URL" BASE_SCHEMA_SQL_PATH=db-bootstrap/base-schema.sql \
  TENANT_DATABASE_URL= ENFORCE_TENANT_RLS=false REDIS_URL= NODE_ENV=test \
  node scripts/db-migrate-local.js

# each smoke, with the same explicit variables:
DATABASE_URL="$DB_URL" DIRECT_DATABASE_URL="$DB_URL" TENANT_DATABASE_URL= ENFORCE_TENANT_RLS=false REDIS_URL= NODE_ENV=test \
  npx tsx scripts/<name>-smoke.ts

psql "$ADMIN_URL" -c "drop database \"$DB_NAME\" with (force)"
```

**Smokes that change the schema or roles** (B2-3's `migration-lock-timeout-smoke.ts` and B2-5's `db-restricted-login-smoke.ts`) **create and drop their own generated database** from `LOCAL_POSTGRES_ADMIN_URL` (loopback only, refused in production), as `scripts/communications-p0-isolation-check.ts` does. They never alter the database in `DATABASE_URL`. Every new `scripts/*-smoke.ts` also runs in CI's database job automatically (`.github/workflows/ci.yml`, "Database smoke tests").

### Gate per task (phase A's)

- `npx tsc --noEmit -p . --incremental false`;
- eslint on the changed files;
- the full `npx vitest run`;
- `npm run lint:crm`;
- the task's smokes against a disposable database.

**Never run `scripts/demo-seed-smoke.ts` in parallel** with anything: it uses a fixed workspace id.

---

## 1. Sections

| Section | File | Tasks | Covers | Effort (developer-days) |
|---|---|---|---|---|
| **B1** Backups and restore | [phase-b/b1-backups-restore.md](phase-b/b1-backups-restore.md) | 6 (2 owner/operator) | Nightly `age`-encrypted DB, roles, files and `.env` to S3 Mumbai (SSE-KMS, no-delete IAM, 30-day lifecycle); a weekly restore **from S3** into a throwaway PostgreSQL; rebuild and key-custody runbooks; doc fixes. **This is also Communications P0 group 6** | 3.5 |
| **B2** Database hardening and safe deploys | [phase-b/b2-db-hardening.md](phase-b/b2-db-hardening.md) | 6 (2 operator) | Measured baseline; memory limits, log rotation, pinned images, PostgreSQL tuning, Redis `noeviction`; migration lock timeout; deploy = backup → stop → migrate → start, with a maintenance page; **the `crm_app` restricted-login release** and the PUBLIC `TEMP` revoke | 3.5 |
| **B3** Alerting, uptime, logs | [phase-b/b3-alerting-uptime.md](phase-b/b3-alerting-uptime.md) | 6 (1 owner) | External monitor with heartbeats; a 5-minute host and app check with guarded restarts; Sentry personal-data scrubbing; access logs kept 180 days (CERT-In); incident and breach runbook | 2.5 |
| **B4** Legal and privacy | [phase-b/b4-legal-privacy.md](phase-b/b4-legal-privacy.md) | 11 | Facts sheet and legal set (terms, privacy, DPA, sub-processors); unbranded legal pages; workspace privacy settings; **notice + per-channel consent with proof on public forms** (1 migration); age gate; **Plivo recording notice + 90-day default**; **erasure: find by email or phone, confirm, one transaction, full table registry**; tracker retired; "unsubscribe from all" stops calls | ≈ 7 |
| **Total** | | **29** | | **≈ 16.5**, plus legal drafting and about 1 day of owner/operator time |

**Calendar:**
- One developer: about 3.5 weeks.
- Two or three developers on disjoint lanes (ops: B1/B2/B3; app: B4): about 1.5–2 weeks.
- Either way: plus 7 nights of backup evidence before the hardening release, and the lawyer's turnaround.

---

## 2. Order of work and dependencies

**Owner, now (no engineering needed):**
- answer the decisions in §6, one at a time;
- B1-0 (AWS bucket, KMS key, IAM user, `age` key);
- B3-0 (monitor account);
- **start legal drafting** as soon as B4-1's facts sheet exists. It's the long pole.

| Step | Tasks | Depends on | Why here |
|---|---|---|---|
| 1 | **B2-1** baseline measurement (operator, read-only) · **B4-1** facts sheet | — | Numbers for B2-2 and Communications group 4; unblocks the lawyer |
| 2 | **B1-1** S3 CLI · **B3-1** ops metrics · **B4-3** privacy settings | — | Independent foundations (disjoint files: 3 parallel agents) |
| 3 | **B1-2** backup orchestrator + `backup` service | B1-1, D1 | Defines the set format |
| 4 | **B1-3** restore test · **B3-2** ops check · **B4-4** form notice and consent (**migration**) | B1-2 / B3-1 / B4-3 | B4-4 is the only migration; nothing else holds one at the same time |
| 5 | **B2-2** compose limits and tuning | B2-1, B1-2 (same compose file) | Uses measured numbers |
| 6 | **B2-3** migration runner · **B4-5** consent card and publish rule · **B4-7** recording notice | — / B4-4 / D10 | Disjoint files |
| 7 | **B2-4** safe deploy flow + Caddy maintenance page | B1-2, B2-3, B2-2 (compose) | Uses the backup script; first edit of the Caddyfile |
| 8 | **B4-6** age gate (if D9 = A) · **B4-8** erasure finder · **B3-3** Sentry scrub | B4-5 / — / — | Disjoint files |
| 9 | **B4-9** erasure engine · **B4-10** tracker · **B4-11** unsubscribe-all | B4-8 / D11 / — | |
| 10 | **B1-4** runbooks · **B3-4** access logs and shipping · **B3-5** breach runbook | B1-3, B2-2 / B1-1, B2-4 (Caddyfile) / B3-0 | Runbooks describe what was built |
| 11 | **B2-5** restricted-login SQL + smoke | B2-3, B2-4 (`migrate` service) | Built and proven on disposable databases |
| 12 | **B4-2** legal pages | B4-1 texts approved, D7 | Never ship placeholder legal text |
| 13 | **Final whole-branch review and full gate** (§8) | all code tasks | |
| — | **Production:** Deploy B-1 → **B1-5** (7 nights + rehearsal) → Deploy B-2 → **B2-6** = Deploy B-3 | §3 | Hardening runs only after a proven restore |

**Shared-file chains** (these tasks never run in parallel with each other):
- `deploy/vps/docker-compose.yml`: B1-2 → B2-2 → B2-4.
- `deploy/vps/caddy/Caddyfile`: B2-4 → B3-4.
- `src/lib/repositories/forms-postgres.ts`: B4-4 → B4-5 → B4-6.
- `src/lib/repositories/privacy-postgres.ts`: B4-8 → B4-9.
- `tests/helpers/shell-stubs.ts`: created in B1-2, extended in B2-4.

---

## 3. Deploying to production

**Before phase B:** the pending phase A, telephony and Communications P0 deploy happens first, as in [phase-a/HANDOFF.md](phase-a/HANDOFF.md) §5 (the owner commits; web and worker are stopped for migrations 0148–0168). Take a manual `backup-postgres.sh` dump for that deploy, as phase A planned.

Phase B adds host scripts. The VPS checkout (`/opt/unnatify-crm`) is updated by the owner (`git pull`) as part of each deploy below. `deploy.sh` only pulls images.

| Deploy | Contents | Downtime | Rollback |
|---|---|---|---|
| **B-1 "ops foundation"** (no migration) | Image with `scripts/ops/*`. Compose: the `backup` and `migrate` services, limits, logging, pinned images, PostgreSQL flags. Host scripts and cron: backup, restore test, ops check. A 4 GB swap file and chrony. New files `.env.backup` and `.env.ops`, and an empty `.env.db-admin`. Monitors switched on | PostgreSQL and Redis restart once to apply the flags and limits: about 1 minute; schedule it | Restore the previous `docker-compose.yml` and `up -d`; remove the cron file |
| **B1-5 evidence period** | 7 nights of green backups, one cron-run restore test, the rebuild rehearsal, ledger entries | none | — |
| **B-2 "app + safe deploy"** | B4 features and the **consent-evidence migration** (the first deploy through the new flow: predeploy backup → stop → migrate → start); Sentry scrubbing; **Caddy redeploy** (body limit, maintenance page, access logs); `ship-logs` cron | web/worker stopped during the migration (seconds); Caddy restart | `rollback.sh` (the migration is additive) |
| **B-3 "DB role hardening"** (B2-6) | `harden-db-roles.sh` under the runbook, with new passwords and env files | about 5 minutes with web, worker and ml-service stopped | `harden-db-roles.sh --rollback` and the previous `.env` |

**After B-2, before any customer:**
- each real workspace sets its privacy notice (Settings › Security › Privacy);
- publishing a public form is blocked without one (B4-5).

**Add to the go-live checklist** (phase A HANDOFF §5/§6b, updated by the coordinator, not this plan):
- `.env.backup`, `.env.ops` and `.env.db-admin` exist with mode 0600, and are sealed in the password manager;
- the cron file is installed;
- B2-6 shows `HARDENED`;
- the legal documents are approved and published.

---

## 4. Migrations

- **One migration:** B4-4's `alter table "CommunicationConsentHistory" add column if not exists "evidence" jsonb` (additive, with lock and statement timeouts).
- **One more only if D7 = click-through:** B4-2's `LegalAcceptance` table.
- **Numbering:** take the next number after `ls migrations | tail -3` **at implementation time**. Today's latest is `0168_telephony_disposition_push.sql`, and Communications may take numbers first. If the number collides, renumber and note it in both handoffs.
- **One migration task in flight at a time.**
- Database role and grant changes (B2-5) are **not** migrations. Migrations run as the schema owner, which can't `ALTER ROLE`. They live in reviewed SQL under `deploy/vps/sql/`, run by the admin login.

---

## 5. What Communications already covers (reuse; don't duplicate)

Source: [communications-phase-0/AGENT_HANDOFF.md](communications-phase-0/AGENT_HANDOFF.md) §1 (decisions), §5 (next brief) and §8 (groups 1–7).

| Topic | Communications owns or decided | Phase B does |
|---|---|---|
| Storage provider | S3 Mumbai, separate backup and app buckets (P0-35) | Uses its own backup bucket and IAM user; never the app bucket (B1-1 refuses it) |
| App files in S3 (group 5) | The S3 driver (P0-36); **moving existing local files, scanning, app-file retention** are still Communications' | B1-2 backs up whichever storage mode is live; no change is needed when files move |
| **Backup/recovery (group 6)** | Listed as a P0 exit item, waiting on the same bucket decision | **B1 builds it.** B1-5's restore evidence is the group 6 evidence. Communications should link [b1-backups-restore.md](phase-b/b1-backups-restore.md) instead of planning a second system |
| Capacity (group 4) | Needs measured budgets | B2-1 measures once for both. B2-2's connection budget reserves 5 connections for `comm_service`. The communications container sets its own limits (spec §19) |
| **Restricted CRM login (group 2)** | Decision and design (G2 §3, §9); `comm_service` is separate and stays Communications' | B2-5 and B2-6 implement the `crm_app` release and the PUBLIC `TEMP` revoke. After B2-6, Communications updates its records |
| Platform-admin alerts (A03) | Durable in-app alert outbox | B3-1 only **measures its backlog**; no new event types |
| Consent registry, opt-in-required gate, preference centre, suppression registry (spec §11, **P2**) | Communications P2, which go-live already waits for | B4-4 writes form consent **proof** into the existing tables (new `evidence` column), so P2 extends it. Hashing suppression entries after erasure is handed to P2 (B4-9 ruling). B4-6 uses today's "opt-out blocks sends" rule until P2 |
| System email (SES, P1) | Communications | Phase B sends **no email**: alerts go through the external monitor |
| Spec §19 monitoring list | Comms-specific metrics: queue age, throttles, unknown acceptance, dead-letter queues | B3 covers the host and the app. Communications adds its metrics to `ops-metrics.ts` and the same thresholds module later |
| Spec §17 retention of communication content | Communications | B4-7 covers only call recordings (telephony) |

**Coordination notes for the Communications handoff** (the coordinator adds them; this plan doesn't edit that file):
1. Group 6 = phase B B1.
2. B4-11 adds PHONE to "unsubscribe from all" in `src/app/api/public/unsubscribe/[outboxId]/route.ts`.
3. B4-4 adds `CommunicationConsentHistory.evidence`.
4. After B2-6, `crm_app` is restricted (no superuser, DDL or PUBLIC `TEMP`); row filtering is still bypassed until phase F.

---

## 6. Decisions (ask one at a time, recommended option first)

Ask each with the AskUserQuestion tool, in this order: earlier ones block earlier tasks. Record each answer here, and in the affected section file as an "Amended after owner decision" block where it differs from the recommendation. **Never ask for keys or passwords in chat.**

**D1. Backup encryption key: "Where should the key that unlocks the backups be kept?"** (blocks B1-2)
- **A (recommended):** a root-only file on the server, so the weekly restore test runs by itself, plus two offline copies the owner keeps: the password manager and a sealed printout. Anyone who controls the server can already read the live database, so the key on the server adds little risk. It still protects against a leaked bucket.
- B: offline only. The weekly test checks only the download and checksums; the owner runs a full restore from their laptop once a month. Stronger if the server is broken into, but weaker proof that backups restore.
- C: no extra encryption; rely on AWS's own (KMS) encryption only. Simplest, but anyone with AWS access can read backups.
- **Owner answer (2026-12-13): A.** The key is a root-only file on the server, plus a password-manager copy and a sealed printout kept offline by the owner.

**D2. Locked backups: "Should backups be locked so nobody can delete them during the 30 days, even with AWS access?"** (blocks B1-0. Object Lock can only be switched on when the bucket is created)
- **A (recommended):** yes, S3 Object Lock in governance mode for 30 days. This protects against ransomware and mistakes; deleting early needs a special permission.
- B: no lock. Versioning, plus a backup user that can't delete; the AWS root account can still delete.
- **Owner answer (2026-12-13): A.** S3 Object Lock, governance mode, 30 days; it must be enabled when the backup bucket is created (B1-0).

**D3. Uptime monitoring: "Which service should watch the CRM from outside?"** (blocks B3-0)
- **A (recommended):** Better Stack (Uptime). Website checks, certificate expiry, heartbeats for the backup and server checks, and an optional status page, in one place; the free tier is likely enough for launch (confirm the current limits at sign-up). Alerts by email, phone app and Slack.
- B: UptimeRobot for the website checks plus Healthchecks.io for heartbeats. Two free tools.
- C: AWS, using health checks, alarms and SNS in the same account. No new vendor, but more setup, and the server needs another AWS key to report heartbeats.
- **Owner answer (2026-12-13): A.** Better Stack (Uptime): website/certificate checks and heartbeats; free tier limits to be confirmed at sign-up.

**D4. Alerts: "Where should alerts reach you, and who besides you?"** (blocks B3-0)
- **A (recommended):** email to the owner and one named technical contact, plus phone-app push for "CRM down" and "Backup failed".
- B: a Slack channel, plus email for backup failures.
- C: WhatsApp. That needs a paid relay; not recommended for launch.
- **Owner answer (2026-12-13): A.** Email to the owner and one named technical contact (named at Better Stack setup), plus phone-app push for "CRM down" and "Backup failed".

**D5. Restricted database login: "What should the CRM's database login lose in the hardening release?"** (blocks B2-5)
- **A (recommended):** superuser powers, ownership of the tables (so it can't change or drop them), access to other databases and temporary tables. Row-level filtering stays bypassed until phase F's staging-tested switch. Small, testable, rollback-able.
- B: superuser only; it keeps owning the tables. The smallest change, but SQL injection could still drop tables.
- C: full row-level security now. That pulls phase F forward: weeks of work plus a staging test, and it delays go-live.
- **Owner answer (2026-12-13): A.** Remove superuser, table ownership/DDL, other-database access and TEMP; row-level filtering stays bypassed until phase F.

**D6. Legal text: "Who writes the terms, privacy policy and DPA?"** (blocks B4-1 hand-off, B4-2, B3-5 §5–6)
- **A (recommended):** your lawyer drafts or approves everything from engineering's facts sheet; engineering publishes.
- B: you adapt reputable SaaS templates, then a lawyer reviews before the first customer signs.
- C: templates only, with no lawyer review. Not recommended: DPDP penalties, and education procurement checks these.
- **Owner answer (2026-12-13): B.** The owner adapts reputable SaaS templates using engineering's facts sheet; a lawyer reviews before the first customer signs. B4-1 delivers the facts sheet plus template outlines; B4-2 publishes after the lawyer review.

**D7. Acceptance: "How do customers accept the terms and DPA?"** (blocks B4-2)
- **A (recommended):** a signed order form or MSA with the DPA attached, per customer. It fits the sales-led, manually invoiced launch; no code.
- B: click-through acceptance by the first workspace admin, with versions recorded. One migration and a screen, about 1.5 days.
- C: both.
- **Owner answer (2026-12-13): A.** A signed order form/MSA with the DPA attached, per customer; no click-through code (the second migration is not needed).

**D8. DPDP notice and consent on forms: "What should public forms show, and where?"** (blocks B4-3, B4-4)
- **A (recommended):**
  - each workspace's notice (English and Hindi, from the lawyer's template, editable per workspace), with a link to its privacy notice, shown just above Submit on **every** public form, and impossible to remove;
  - sending the enquiry needs no tick box;
  - optional, **unticked** marketing boxes per channel (Email, WhatsApp, SMS, Calls), chosen per form;
  - a form can't be published until the workspace has set its privacy-notice link.
- B: the same, plus one **required** "I agree to the privacy notice" tick box on every form.
- C: the notice link only, with no consent boxes; marketing consent waits for Communications P2.
- **Owner answer (2026-12-13): A.** Notice above Submit on every public form (EN/HI, editable, not removable), no tick box for the enquiry, optional unticked per-channel marketing boxes, no publishing without a privacy-notice link.

**D9. Under-18 enquiries: "Should phase B handle people under 18?"** (blocks B4-6)
- **A (recommended):** yes, minimally. An "Are you 18 or older?" question, on by default for new forms and switchable. Under 18 needs a parent/guardian agreement tick and gets no marketing. Guardian details and full handling come in phase D.
- B: no; leave it all to phase D's student lead model.
- C: as A, but off by default.
- **Owner answer (2026-12-13): C.** The minimal age question and guardian tick as in A, but **off by default**; each workspace switches it on per form. B4-6 builds it with the default off.

**D10. Call recordings: "Notice and how long recordings are kept?"** (blocks B4-7)
- **A (recommended):** a spoken notice is mandatory whenever recording is on (wording editable in English and Hindi, but not removable), and new recordings are kept **90 days** unless the workspace chooses otherwise (0 = keep).
- B: mandatory notice; recordings kept until deleted (today's default).
- C: notice optional per workspace; 90 days.
- **Owner answer (2026-12-13): A.** Mandatory spoken notice when recording is on (EN/HI editable, not removable); new recordings kept 90 days by default (0 = keep).

**D11. Website-visit tracker: "Retire it, or rebuild it safely now?"** (blocks B4-10)
- **A (recommended):** retire it now. It can't work from real browsers today, no screen offers it, and it leaks whether an email is a lead.
- B: rebuild it safely now (about 1.5 days): a site key, signed per-lead link tokens, identical replies, rate limits, off by default.
- **Owner answer (2026-12-13): A.** Retire the tracker endpoint now.

**Planner choices made without asking** (listed so the owner can object; each becomes a `Ruling:` in the ledger):
- `age` for encryption.
- Upload with the existing AWS SDK in a one-off container.
- The backup user can't delete; lifecycle rules do the deleting.
- RPO ≤ 24 h, RTO 4 h target. WAL archiving deferred.
- The monitor delivers alerts, not the server.
- Restarts only for web and worker.
- Suppression entries kept in plain form after erasure; hashing handed to Communications P2.
- The consent `evidence` stores hashed IP and user agent, never raw.
- Legal pages unbranded and not linked from the white-labelled sign-in page.
- Starting memory limits and PostgreSQL flags, adjusted after B2-1.

### Recorded answers

*(None yet. Format: `D<n> — <answer> (owner, <date>)`. Then amend the section file.)*

---

## 7. Not in phase B (where each goes)

| Item | Finding | Goes to |
|---|---|---|
| Zero-downtime deploys, graceful web drain | OPS-6 | Phase F |
| Slimmer images, scanning all images, SBOM | OPS-9 | Phase F |
| Staging environment, release versioning | OPS-10 | Phase F (B1-3's throwaway restore is partial staging) |
| Rotating `MARKETPLACE_SECRET_ENCRYPTION_KEY` (versioned ciphertext) | OPS-11 rest | Phase F. B1 only adds sealed copies of `.env` |
| A minimal public `/api/health` | OPS-12 rest | Phase F (Low) |
| `create index concurrently` / a no-transaction migration marker | BE-21 rest | Phase F. Stop-the-world deploys (B2-4) make it unnecessary for now |
| Continuous WAL archiving (point-in-time recovery) | OPS-1 option | At about 10 customers |
| Managed PostgreSQL, or a replica on a second server | OPS-2 (3) | At the upgrade triggers in audit §10 Q6 |
| Publishing voice-bot and ML images from CI | OPS-2 (2) | Phase F (the voice bot is off at launch) |
| Row-level security enforced for the app | prior S5 | **Phase F**, after a staging test |
| DLT for SMS, NCPR scrubbing | LEGAL-5 | Phase C / Communications |
| Opt-in required before WhatsApp and promotional sends | LEGAL-11 | Communications P2 / P4 |
| Per-workspace AI on/off and India-only providers | LEGAL-12 rest | Phase C |
| Tamper-evident audit log | LEGAL-13 | Phase F |
| Guardian fields and a minor flag excluded from scoring | LEGAL-2 rest | Phase D (student lead model) |
| Voice-bot AI and recording disclosure, transcript retention | VB-7 | When the voice bot resumes (before VB-2) |
| Load tests, browser tests in CI | TEST-1/2 | Phase F |
| README and doc clean-up | DOC-1/3/4/5 | Phase F |

---

## 8. How to execute (phase A method)

Run the same way as phase A ([phase-a/HANDOFF.md](phase-a/HANDOFF.md) §2):

1. **Approval first.** Ask the §6 decisions one at a time and record them. The owner says "start phase B".
2. **One implementer per task.** For each task:
   - extract the brief with `WORK=/private/tmp/phase-b-work docs/phase-a/work-log/brief.sh ../phase-b/<file>.md B<n>-<m>`. The script resolves its argument under `docs/phase-a/`, hence `../phase-b/`. It matches the `### Task B<n>-<m>:` headings;
   - snapshot with `snap.sh`;
   - dispatch one implementer subagent with: the brief, `docs/phase-a/work-log/CONSTRAINTS.md`, the section file's header (everything above its first `### Task`) as context, earlier task reports for interfaces, the parallel rules and a report path.
3. **Review.** The coordinator reviews small diffs inline. **These go to an independent (opus) reviewer:** B1-2, B1-3, B2-4, B2-5 (security-critical SQL), B4-4 (consent and transaction), B4-9 (data-destroying) and B4-7 (telephony XML). Then a fix round with the same implementer.
4. **Ledger.** Record `Task B<n>-<m>: complete` and every judgement call as `Ruling: <what> — <why> — <cost if wrong>` in [phase-b/LEDGER.md](phase-b/LEDGER.md). Update [phase-b/HANDOFF.md](phase-b/HANDOFF.md) after every task.
5. **Parallelism.**
   - At most **3 concurrent agents**, only on **disjoint file lists** (see the shared-file chains in §2).
   - **One migration task in flight.**
   - Agents never edit another agent's files, and re-run gates if a failure is only in someone else's files.
   - When an agent is cut off, resume it with SendMessage.
   - Never run `demo-seed-smoke.ts` in parallel.
6. **Operator tasks** (B1-0, B1-5, B2-1, B2-6, B3-0) are written as checklists for the owner or operator. Agents prepare them but never touch the production server, AWS or the monitor account themselves.
7. **Close.**
   - A final whole-branch review by independent reviewers per area: ops scripts and compose; database roles and migrations; privacy, consent and erasure; telephony; UI.
   - Fix batches.
   - The **full gate on a quiet machine:** tsc, `npm run lint:crm`, the full vitest run, every `scripts/*-smoke.ts` one at a time against a disposable database with `demo-seed-smoke` last, B2-5's full smoke loop as the hardened login, and `npm run build` (may need `NODE_OPTIONS=--max-old-space-size=8192`).
   - Then a plain-language owner summary: deploy steps, browser checks and the operator checklists.
8. **Git.** Never write to git, and give no git commands until the owner says everything is done.

## 9. Handoff and ledger

- **Handoff:** [docs/phase-b/HANDOFF.md](phase-b/HANDOFF.md), the entry point for any agent continuing phase B (status, next task, rules).
- **Ledger:** [docs/phase-b/LEDGER.md](phase-b/LEDGER.md): dated lines, task completions, rulings, operator evidence (B2-1 baseline, B1-5 restore and rehearsal results, B2-6 output).
- **Reused tooling:** `docs/phase-a/work-log/brief.sh`, `snap.sh`, `pkg.sh`, `CONSTRAINTS.md`, `PARALLEL-RULES.md`.
- **Linking:** the phase A handoff (§6a) and the Communications handoff (§5, group 6) should link this plan. The coordinator adds those links; this plan doesn't edit them.
