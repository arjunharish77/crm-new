# Communications P1: plan and index

> **Status, 15 December 2026:** P1 is now **built locally** (implemented locally and locally tested; CRM side reviewed once, fixes not re-reviewed; the P0–P3 final CI-like gate passed locally with the CI job emulated). Nothing is committed, deployed or integration tested. The "nothing in it is built" and "has not started" wording below is the 13 December planning state, kept as written. Current status: [HANDOFF.md](HANDOFF.md); the source of truth is [LEDGER.md](LEDGER.md).

**Written 13 December 2026. Status: this is a plan, nothing in it is built.** P0 release exit is incomplete, so P1 implementation has **not started** and must not start until the entry criteria in §3 are met (owner decision P0-28: follow the spec order). No source, test, migration, AWS resource, DNS record or production setting exists because of this document.

**Authority:** the approved [engineering specification](../Unnatify_Communications_Engineering_Spec.md) (all of D01–D23 and T01–T30 stay mandatory; §20 defines P1). P0 state comes from the [P0 handoff](../communications-phase-0/AGENT_HANDOFF.md), [PROGRESS](../communications-phase-0/PROGRESS.md) (P0-28 to P0-37), the [P1 execution contract in P0_IMPLEMENTATION §2](../communications-phase-0/P0_IMPLEMENTATION.md#2-p1-execution-contract-defined-by-p0) and the owner-approved [Group 2 design](../communications-phase-0/G2_SERVICE_PRINCIPAL_DESIGN.md). If this plan and those records disagree, the records and the spec win; correct this plan.

| Section file | Covers |
|---|---|
| [p1-1-service-skeleton.md](p1-1-service-skeleton.md) | Contracts package, `apps/communications`, health/readiness, `comm` schema and `comm_service` role, signed internal routes, Docker service |
| [p1-2-intent-outbox-dispatch.md](p1-2-intent-outbox-dispatch.md) | Lifecycle columns, platform intents, attempts, `UNKNOWN_ACCEPTANCE`, claim/lease/fence operations, queues, fairness, reserved auth capacity |
| [p1-3-ses-adapter-events.md](p1-3-ses-adapter-events.md) | SES v2 send, SNS→SQS intake into `comm.provider_event_inbox`, CRM projection, dedupe, simulator tests |
| [p1-4-auth-system-templates.md](p1-4-auth-system-templates.md) | Sealed auth payload, reset/invite/(OTP) and system notices through SES, no tracking, controlled cutover |
| [p1-5-aws-runbook.md](p1-5-aws-runbook.md) | Manual account-level AWS steps (spec §7) for Mumbai, with who does what |
| [HANDOFF.md](HANDOFF.md) / [LEDGER.md](LEDGER.md) | Current state and dated log for P1 |

> **Amended after the AWS reconciliation (owner approval, 2026-12-13). These notes override the text below where they differ.** Full reasoning: the Claude Docs report "Communications P1: AWS reconciliation and implementation plan" and [LEDGER.md](LEDGER.md).
>
> - **Decisions approved:** (1) P1 coding starts now, **local only**; no P1 production migration or deploy before P0 exit and explicit approval. (2) WP-10 adds a **forced password change** for administrator-set passwords, enforced server-side (API too), existing users unaffected, MFA kept, sessions invalidated, audited, admin-visible. (3) `deploy/aws/p1/01–05` retired to `deploy/aws/p1/retired/` (refuse to run); the read-only `verify-event-pipeline.sh` stays and fails closed on the wrong account. (4) The two AWS keys are installed only at the P1 dark deploy.
> - **AWS (WP-11): done and verified** (handover + read-only verification, LEDGER 2026-12-13). Production access already granted. Two negative IAM tests (unapproved From address; unapproved configuration set) are **pending acceptance tests before the staff canary**: simulator recipients only, credentials via hidden input in an isolated shell (no CLI profile), and the result must be an IAM `AccessDenied`, not a validation or tenant error.
> - **Runtime: two containers from one image** — `communications-sender` (SES key only) and `communications-events` (SQS key only), plus `comm-redis`; `COMM_ROLE=sender|events`; independent readiness, heartbeat, restart and shutdown; events keep running while sending is paused. Container user uid 10010.
> - **`comm_service` role** is created by ops SQL run as `crm_admin` (`deploy/vps/sql/`), never by a migration (after the restricted-login release migrations run as `crm_owner`, which cannot create roles).
> - **Entry criteria now:** E2 (decisions) and E3 (AWS) hold; E1-G1 (platform audit) deployed; E1-G5 credentials implemented locally (G5, P0-41). Still open for any P1 **production** step: E1 (P0 exit), E1-G3 (owner commit + green CI), E1-G4 (busy-hours measurements), E1-G6 (backup evidence), E1-G7 (notification window).
> - **Status vocabulary for every work package:** planned → implemented locally → locally tested → reviewed → committed → deployed → integration tested → production accepted. Generated code is never "done".
> - **Separation from P0:** P1 lives in new paths (`apps/communications/`, `packages/communication-contracts/`, migrations 0171+, new modules/tests, `deploy/aws/p1/retired/`); shared files touched are listed in each WP report so the owner can commit P0 first. The B10 `dispatcher='LEGACY'` discovery filter in `communications.ts` is deferred until after the P0 commit (the column defaults to `LEGACY`, so behaviour is unchanged meanwhile).
> - **Proposed auth-email latency targets (owner to confirm before the WP-6 performance tests):** queue wait (intent → claim) p95 ≤ 2 s / p99 ≤ 5 s normally and p95 ≤ 5 s while shared capacity is saturated; internal processing (claim → SES call) p95 ≤ 500 ms; SES acceptance (call → response) p95 ≤ 1.5 s, alert above 3 s; intent → SES-accepted p95 ≤ 5 s normally, ≤ 10 s saturated, zero auth messages dropped. Delivery to the inbox is reported (DELIVERY event times) but not a target: it depends on recipient servers.
> - **Proposed quota behaviour (WP-6; owner to confirm):** limits from `GetAccount` refreshed every 5 minutes; recipients counted, not API calls; reserve = ceil(max(1, 20 % × rate)) per second and 10 % of the 24 h quota, auth may borrow shared capacity, non-auth never uses the daily reserve. **Redis unavailable** → non-auth sending stops (fail closed); auth continues only on a conservative local budget of 1 recipient/s for the single sender container, logged and alerted. **Stale quota** → last known values for 15 min, then 50 % of them, alert after 60 min; never above the last known limit. **Simultaneous restarts** → state lives in the comm Redis (atomic Lua token bucket + rolling 24 h counters); if Redis was emptied, the 24 h usage is rebuilt from `comm.attempt` before any send. **No safe capacity** → nothing sends; messages wait; alert. **AWS lowers the quota** → the next refresh recomputes reserves and pauses non-auth until usage is back under the new limit. **Alerts at 70/85/95 %** → one per threshold per rolling hour, cleared below threshold − 5 %, delivered as in-app platform alerts through the A03 outbox (works when SES is down); a CloudWatch metric would need an IAM change (owner approval) and is not planned.
> - **Effort (updated):** WP-1 3, WP-2 2, WP-3 2, WP-4 2, WP-5 4, WP-6 5, WP-7 3, WP-8 4, WP-9 4, WP-10 6 (with the forced password change), WP-12 3 + window, WP-13 1 → about **39 developer-days**; the two-container runtime adds about 0.5 to WP-1.

## 1. Goals

P1 delivers, per spec §20 and the [phase 0 audit P1 checklist](../COMMUNICATIONS_PHASE_0_AUDIT.md#p1--service-durable-lifecycle-and-central-sesauthentication):

1. **Independent service (D01).** A TypeScript service built from `apps/communications` with its own image and Compose service, a small shared `packages/communication-contracts`, no new framework and no import of the Next.js application graph. Health and readiness, graceful drain, bounded pools, structured redacted logs.
2. **Least-privilege data access (owner-approved G2).** The `comm_service` database role sees only schema `comm`. Everything about CRM data goes through signed, fixed-purpose CRM operations under `/api/internal/communications/*`, with the claim fence.
3. **Durable intent and outbox.** `CommunicationOutbox` stays the canonical business message. Additive lifecycle columns, append-only attempts, `UNKNOWN_ACCEPTANCE`, idempotency keys and expiry. Platform authentication/system email uses an explicitly separate platform-scope intent, never a null-tenant business send (P0 §2, G2 §6).
4. **Queues and fairness.** Six workloads (authentication, interactive, transactional, campaign, provider events, provisioning). Real reserved SES capacity for authentication and bounded per-tenant fairness. Redis loss recovers from SQL.
5. **Central SES (D02, D15).** Manual account-level setup in Mumbai (ap-south-1) by the owner, following [p1-5](p1-5-aws-runbook.md). Platform identities `auth.` and `notify.` (D03 platform scope only), platform configuration sets with no tracking, SNS→SQS event route with both DLQs and alarms.
6. **Send and event pipeline.** SES v2 adapter with a bounded failure taxonomy. Correlation tags and acceptance persistence. SQS intake commits a deduplicated normalized event before it acknowledges. CRM projects events monotonically.
7. **Authentication and system templates (spec §9).** The existing password reset and MFA-change notice move to SES behind a migration flag, never dual-sent. Invitation and OTP are handled per decision Q6. No tracking and no raw tokens in logs or history. Business entitlements never block permitted auth.
8. **Migration.** A controlled cutover from the current `SYSTEM_SMTP_*` path (`src/lib/server/system-email.ts`) to SES: simulator first, then staff canary, then everyone, with temporary rollback. SMTP credentials are removed once verified (spec §9 "Migration from Zoho"; the current provider behind `SYSTEM_SMTP_HOST` on the VPS is not yet confirmed, see input I2).

### Not in P1 (stays mandatory, later phases)

Tenant SES tenants, domains and configuration sets, sender RBAC, consent/preferences, the credit ledger, the historical modal and real-time timeline (P2); campaigns, A/B, drag-and-drop, approvals, reputation, analytics, BYO SES (P3); WhatsApp (P4–P5). **Every tenant business email keeps going through the existing B10 worker (SMTP/HTTP) during P1.** The P1 lifecycle is built and tested for tenant rows, but no tenant row is switched to the new dispatcher in production (the "dark" rule in §7).

## 2. What P0 gives P1 today (real, local only)

| Asset | Path | State |
|---|---|---|
| Signing/verification + claim fence | `src/lib/server/comm-service-signature.ts`, `tests/comm-service-signature.test.ts` | Unit-tested, **not mounted** (P0-34) |
| `comm_service`-shaped role fixture | `scripts/lib/comm-service-role-check.ts` in `scripts/communications-p0-isolation-check.ts` | Fixture-only `comm` schema; PUBLIC `TEMP` default noted (G2 §3) |
| Scoped CRM worker (B10) | `processCommunicationOutbox` in `src/lib/server/communications.ts` | Exact tenant scope, lease, provider outside transaction. **No** acceptance uncertainty; generic retry can duplicate after a crash (B10 limits) |
| Producers (B16/B17) | `queueCommunicationForTenant` in `communications.ts`, `src/lib/server/system-actor.ts` | Tenant/channel reference checks, system actor rule |
| Platform alert outbox (A03) | `src/lib/server/platform-alert-contract.ts`, `platform-alert-outbox.ts`, job `notifications.processPlatformAlerts` | Fixed v1 contract (USAGE_LIMIT/MODULE_TRIAL only) |
| Job registry/worker | `src/lib/server/job-registry.ts`, `scripts/worker.ts`, `src/lib/server/job-fairness.ts` | Four CRM queue classes; approximate fairness for heavy jobs only |
| System email | `src/lib/server/system-email.ts` (nodemailer, `SYSTEM_SMTP_*`) | Callers: `requestPasswordResetByEmail` in `src/lib/server/password-policy.ts`, `notifyMfaChange` in `src/lib/server/mfa.ts`; gate in `src/app/api/auth/forgot-password/route.ts` |
| S3 driver | `src/lib/storage/s3-storage.ts` (`@aws-sdk/client-s3` 3.1179.0) | Real-SDK smoke against a stand-in only; no bucket yet |
| PG16 harness | `scripts/communications-p0-isolation-check.ts` + `scripts/lib/*` | Focused **0**, expanded ID-only **0**, historical **2 / B07 only** (P0-37) |

**Facts that change the P1 scope** (verified in code on 13 Dec 2026):
- **No invitation email exists.** `POST /api/users` (`src/app/api/users/route.ts`), called by `src/app/dashboard/settings/access/users/invite-user-dialog.tsx`, has the admin set the new user's password; no invite token or email is sent.
- **No email OTP exists.** MFA is TOTP (`src/lib/server/totp.ts`, `mfa.ts`). The P0 audit already says "MFA here already uses TOTP, not email OTP". The §20 phrase "OTP/reset/invite" therefore needs decision Q6.
- **Admin-generated reset tokens** (`adminGeneratePasswordResetToken`) are shared by the admin, not emailed. They are untouched by P1.
- `CommunicationOutbox."tenantId"` is `NOT NULL` (`db-bootstrap/base-schema.sql`); platform users (`User."tenantId"` null) cannot have an outbox row. This confirms the separate platform intent (engineering choice E2).
- `writeAuditRow` (`src/lib/server/audit-write.ts`) refuses a null tenant (`TENANT_CONTEXT_REQUIRED`). Platform-scope audit is still the open P0 group 1 item, and P1 needs it (§3, E1-G1).
- Caddy already answers `respond /api/internal/* 404` (`deploy/vps/caddy/Caddyfile`). P1 needs **no public route**: SES events arrive by SQS pull.
- The shared Redis (`deploy/vps/docker-compose.yml`) has no `maxmemory` (so no eviction) but holds the CRM's own job queues. Its password must not be given to the comm service (engineering choice E9).

## 3. Entry criteria (P1 implementation may start only when all hold)

Status column is **honest as of 13 December 2026: none of these hold yet.**

| ID | Criterion | Why P1 needs it | Status now |
|---|---|---|---|
| E1 | **P0 exit per spec §20**: current commit map, passing security/build tests, staging backup restore; and all seven P0 groups closed with their evidence (owner, P0-28) | Owner's spec-order rule | Open |
| E1-G1 | Group 1 remainder: platform-wide audit, full IdP/ingress, broader credential transition | **Hard:** P1 writes platform-scope intents and Super Admin settings changes that need a durable platform audit (today `writeAuditRow` requires a tenant) | Open |
| E1-G2 | Group 2: P0 pieces done. The `comm` migrations/routes **are P1 work**. The `crm_app` hardening release is a **go-live** gate (owner decision 3), not a P1 entry gate | Clarifies scope | P0 part done |
| E1-G3 | Group 3: owner's commit, clean install, fresh build, Docker image, green remote CI | **Hard:** P1 adds a second image and CI steps; needs a known-good baseline | Open (needs the owner's commit) |
| E1-G4 | Group 4: measured VPS CPU/RAM/DB connections, Redis policy, pool budgets | **Hard:** sets `comm_service` connection limit (placeholder 5), container `mem_limit`/`cpus` (spec placeholder 512m/0.75), comm Redis memory cap, auth queue-wait targets (T28) | Open (needs operator measurements) |
| E1-G5 | Group 5: real app-file bucket/IAM, scanner decision, retention; credential-reference/rotation contract | **Hard for secrets:** P1 holds AWS keys, a signing key and a DB password in Docker secret files and needs the rotation contract. **Weak for storage:** P1 has no attachments or archives | Driver + copy tool done; bucket/IAM/scanner/retention open |
| E1-G6 | Group 6: off-host encrypted backup and a tested restore of DB/roles/files/keys | **Hard:** spec §19 release sequence requires backup before the additive production migration, and rollback before the cutover | Open |
| E1-G7 | Group 7: notification reader-first rollout | Weak (ordering only; P1 adds no notification producer) | Open (needs a deploy window) |
| E2 | Owner answers the decisions in §11 before the work package each one blocks (mapping in §11) | Some WPs cannot be built correctly without them | Not asked yet |
| E3 | AWS account exists, with MFA and budgets ([p1-5](p1-5-aws-runbook.md) Step 1). Shared with group 5, which needs the same account for S3 | WP-11 and all real-AWS evidence | Not created |

The AWS account (E3) and the owner's DNS/AWS console work are the only items that can usefully start **before** P0 exits, because group 5 also needs the account. Engineering performs no AWS, DNS or network action.

## 4. Exit evidence (spec §20, plus the audit's P1 exit)

P1 is done only when all of these are recorded with date, commit/image, migration IDs and redacted identifiers (TRACEABILITY §5 record):

1. **Controlled OTP/reset/invite tests.** Password reset end to end through SES (simulator in sandbox, then a controlled real inbox after production access): expiry, single use, no tracking, no secrets in logs. Invite and OTP per decision Q6. If OTP is ruled out, record "OTP: not a product flow (TOTP only), owner decision Q6" instead of a pass.
2. **Simulator tests (T06).** success, bounce, complaint and suppressionlist simulator sends travel through config set → SNS → SQS → `comm.provider_event_inbox` → CRM projection, with simulator effects kept out of real suppression and business reporting.
3. **SES production access before any external send.** `ProductionAccessEnabled=true` recorded from `aws sesv2 get-account`. Until then the service's send-mode guard refuses any recipient that is not a simulator or allowlisted verified address (P1-3.1).
4. Foundations of **T03, T06, T07, T08, T25** pass; G2 §7 service authentication and isolation tests pass (T01 service paths).
5. A healthy targeted canary (platform staff) and an **owner-approved auth cutover**. SMTP removed after the rollback window.
6. Records updated: this folder's HANDOFF/LEDGER, the P0 TRACEABILITY rows for the D/T IDs in §8, and the spec §21 evidence record. Never claim more than was run.

## 5. Work packages, in order

"Blocks on" lists both other work packages and the decisions in §11. WP-11 (owner AWS work) runs in parallel once E3 holds.

| WP | Work (section file) | Blocks on |
|---|---|---|
| WP-1 | Contracts package + move signing primitives into it; `apps/communications` skeleton (config/secret files, health/readiness, drain, redacted logs, import boundary); build/lint/test/CI wiring ([p1-1](p1-1-service-skeleton.md) 1.1–1.3) | E1 |
| WP-2 | Migration: `comm` schema, `comm_service` role, append-only tables, CRM read grants, nonce table; harness promotes the G2 §7 tests to the real migration (p1-1 1.4–1.5) | E1 |
| WP-3 | Signed internal route wrapper, durable nonce store, signed `ping` route, env-gated (p1-1 1.6) | WP-2 |
| WP-4 | Migrations: `CommunicationOutbox` lifecycle columns; `PlatformMessageIntent`, platform suppression, platform communication settings; B10 discovery limited to `dispatcher='LEGACY'` ([p1-2](p1-2-intent-outbox-dispatch.md) 2.1–2.2) | E1 |
| WP-5 | CRM operations: platform intent producer, claim (fair, fenced, open-attempt → `UNKNOWN_ACCEPTANCE`), eligibility, payload, outcome; expiry/reconcile jobs (p1-2 2.3–2.6) | WP-3, WP-4 |
| WP-6 | Service dispatcher, six workload queues on the comm Redis, attempt/result writes, outcome reporter, Redis-loss recovery, rate budget with reserved auth capacity (p1-2 2.7–2.8) | WP-1, WP-5, Q8 |
| WP-7 | Dependency: `@aws-sdk/client-sesv2` and `@aws-sdk/client-sqs` (owner runs the install); SES adapter, failure taxonomy, send-mode guard; SDK smoke against a stand-in ([p1-3](p1-3-ses-adapter-events.md) 3.0–3.2) | WP-6, Q2, Q3 |
| WP-8 | SQS intake and SES event normalization into `comm.provider_event_inbox` (p1-3 3.3–3.4) | WP-2, WP-7 |
| WP-9 | CRM projection job: correlation, monotonic projection, platform suppression, simulator exclusion, unknown-acceptance reconciliation, quarantine (p1-3 3.5) | WP-4, WP-8 |
| WP-10 | Platform templates, reset/MFA-notice producers on the intent path, invite/OTP per Q6, system-email facade, platform admin controls, no-secret/no-tracking proofs ([p1-4](p1-4-auth-system-templates.md) 4.1–4.8) | WP-5, Q4, Q5, Q6, E1-G1 |
| WP-11 | Owner's manual AWS steps 1–2 and 4–6 ([p1-5](p1-5-aws-runbook.md)); Step 3 production access requested only after WP-12a evidence | E3, Q1–Q5 |
| WP-12 | Release: (a) dark deploy and simulator acceptance in the real account (p1-3 3.6); (b) production access; (c) staff canary; (d) cutover; (e) SMTP removal (p1-4 4.9) | WP-1…WP-11, E1-G4, E1-G6, Q7 |
| WP-13 | Evidence, traceability, P1 exit review | WP-12 |

Ordering logic: WP-1, WP-2 and WP-4 are independent of each other; WP-3 needs WP-2's nonce table; nothing calls a route before WP-3; nothing sends before WP-7's guard exists; nothing reaches a real user before production access (WP-12b) and the owner's cutover approval.

## 6. Migrations needed (described; numbers are the next free ones at implementation time)

All are **additive**, use `lock_timeout`/`statement_timeout` like 0165/0166, run inside the runner's transaction (`scripts/db-migrate-local.js`), and keep the previous CRM image working. Production tables are demo-sized today, but row counts and locks must be re-measured before the release (spec §19).

| # | Content | WP |
|---|---|---|
| M-A | Schema `comm` owned by the migration admin; role `comm_service` created `NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT NOREPLICATION` with no memberships (the operator later sets `LOGIN`, password and connection limit outside migrations); `comm.attempt`, `comm.attempt_result`, `comm.provider_event_inbox`, `comm.service_heartbeat` with FORCE RLS and INSERT/SELECT-only policies (heartbeat upsert); `USAGE` on `comm` only; SELECT for the CRM app role; owner-checked FKs to `public` intent tables | WP-2 |
| M-B | `public."CommServiceNonce"` (keyId, nonce, expiresAt; PK keyId+nonce) per G2 §8 | WP-2 |
| M-C | `CommunicationOutbox` additive lifecycle: `dispatcher` (`LEGACY` default, `COMM_SERVICE`), `claimId`, `claimGeneration`, `idempotencyKey`/`requestHash` with a tenant-scoped partial unique index, `category`, `expiresAt`, `acceptedAt`, `latestEventAt`/`latestEventType`, `deliveryState`; status check extended with `UNKNOWN_ACCEPTANCE` and `EXPIRED`; partial claim index for `dispatcher='COMM_SERVICE'` | WP-4 |
| M-D | `public."PlatformMessageIntent"` (platform-scope, no tenant RLS shortcut; documented as a platform table like `PlatformAdmin`), `public."PlatformEmailSuppression"`, `public."PlatformCommunicationSettings"` singleton (auth/system route flag and canary allowlist), plus `public."CommunicationEventProjection"` (CRM-owned projection state per inbox row) | WP-4, WP-9 |
| M-E | Only if Q6 chooses an invitation email: a purpose column (`RESET`/`INVITE`) on `PasswordResetToken`, or a separate invite token table; decided in P1-4.4 | WP-10 |

No migration touches `deploy/vps/sql/notifications-id-payload.sql` (group 7) or relaxes any existing grant. `CREATE INDEX CONCURRENTLY` is not available inside the runner's transaction; if a production table has grown by release time, split that index into a reviewed out-of-band step.

## 7. Deploys, feature flags, dark launch and canary (spec §19)

**Flags (all default to the safe value):**

| Flag | Where | Values / effect |
|---|---|---|
| `COMM_INTERNAL_API_ENABLED` | CRM web env | Unset/false: every `/api/internal/communications/*` route returns 404 even with a valid signature |
| `COMM_SERVICE_ENABLED` | service env | false: the container runs health/readiness only; no claims, no SQS polling |
| `COMM_DISPATCH_WORKLOADS` | service env | Comma list of workloads the service may claim. Empty by default. P1 production enables `auth,transactional` (platform scope only) |
| `COMM_EVENTS_ENABLED` | service env | false: SQS intake off |
| `COMM_SES_SEND_MODE` | service env | `simulator` (only `*@simulator.amazonses.com`), `allowlist` (simulator plus `COMM_SES_TEST_RECIPIENTS`), `live`. `live` is refused at boot and on every send while SES `ProductionAccessEnabled` is false (exit evidence 3) |
| `CommunicationOutbox.dispatcher` | data | `LEGACY` default. No production tenant row is set to `COMM_SERVICE` in P1 |
| `PlatformCommunicationSettings.systemEmailRoute` | DB singleton, platform admin UI | `SMTP` (default) → `SES_CANARY` (platform admins and an explicit user allowlist) → `SES`. Chosen once per message when the intent is created, so a message is never dual-sent. Changes are audited (needs E1-G1) |

**Release sequence** (actual Compose commands; never restart the website or unrelated services; `deploy/vps/scripts/deploy.sh` keeps targeting only `web worker`):
1. Clean install, typecheck (CRM and service), lint, unit, PG16 harness. Build both images; record digests.
2. Backup (group 6 tooling) → `deploy.sh` (additive migrations M-A…M-D, CRM image with internal routes off).
3. The operator sets `comm_service` LOGIN/password/connection limit and the secret files ([p1-5](p1-5-aws-runbook.md) Step 7). `docker compose … up -d --no-deps --wait comm-redis communications` with `COMM_SERVICE_ENABLED=false`. Health and readiness checked.
4. Enable `COMM_INTERNAL_API_ENABLED` on web; signed ping from the service passes. Enable `COMM_EVENTS_ENABLED`, then `COMM_DISPATCH_WORKLOADS=auth,transactional` with `COMM_SES_SEND_MODE=simulator`. Run the simulator acceptance (P1-3.6) against the production account while SES is still in sandbox.
5. Request SES production access (owner, [p1-5](p1-5-aws-runbook.md) Step 3), describing only implemented controls.
6. After approval: `COMM_SES_SEND_MODE=allowlist`, then `live`; `systemEmailRoute=SES_CANARY` (staff only). Monitor queue age, unknown acceptance, bounces, DLQs for the agreed window.
7. Owner approves the cutover → `systemEmailRoute=SES`. SMTP stays configured as a **temporary** rollback only (spec §9) for the agreed window, then the `SYSTEM_SMTP_*` values are removed.

**Rollback:** set `systemEmailRoute=SMTP` (new intents only; queued SES intents drain or expire, never re-sent by SMTP), stop dispatch (`COMM_DISPATCH_WORKLOADS=` empty), keep SQS retained, reconcile accepted/unknown rows. Never down-migrate accepted history. The prior CRM image ignores the new columns and tables.

## 8. Mapping to D and T IDs

| ID | P1 contribution | Where |
|---|---|---|
| D01 | Independent container, own image, bounded resources, health/drain | p1-1 |
| D02 | Central SES account (central first); final email SES-only for platform mail at P1 exit | p1-3, p1-5 |
| D03 | Platform domains used **only** for auth/system; no business send can choose them (guard + test) | p1-3.1, p1-4 |
| D05 | Real Reply-To for system mail where a mailbox exists (Q5); no inbound | p1-4 |
| D09 | Platform hard-bounce/complaint suppression; account suppression list; simulator isolation | p1-3.5 |
| D11 | Event payloads redacted in PostgreSQL; no files in P1 | p1-3 |
| D13/D14 | Not user-facing in P1; event projection columns prepared for P2 timeline | p1-2.1, p1-3.5 |
| D15 | Manual account setup runbook; no automated tenant provisioning yet | p1-5 |
| D23 | Platform auth independent of tenant business entitlements; business disable cannot unlock or block it | p1-2.4, p1-4 |
| T01 | Service paths: role denied outside `comm`; signed operations refuse forged/foreign/stale claims | p1-1.5, p1-2.4–2.5 |
| T03 | Auth expiry, priority, reserved capacity, no tracking, no secrets in logs | p1-2.8, p1-4.8 |
| T05 (platform part) | Platform identities verified (DKIM/MAIL FROM/DMARC) and received headers show alignment | p1-5, p1-3.6 |
| T06 | Simulator success/bounce/complaint through SNS→SQS→inbox→projection | p1-3.6 |
| T07 | Transport duplicate vs genuine repeat; out-of-order never regresses | p1-3.3–3.5 |
| T08 | Timeout after transmit / crash before commit → `UNKNOWN_ACCEPTANCE`; no blind resend | p1-2.4–2.7, p1-3.1 |
| T25 | Worker restart, Redis loss, DB outage, SQS visibility/DLQ/replay: no lost acknowledged event, no duplicate send | p1-2.7, p1-3.3 |
| T26 (partial) | Platform pause stops dispatch; tenant suspension cannot block platform auth | p1-2.4 |
| T28 (partial) | Auth queue protected under synthetic non-auth load; finite pools/memory | p1-2.8 |
| T29 (partial) | Service image rollback and flag rollback without losing accepted/unknown state | §7, p1-4.9 |

The other T scenarios are P2–P6. P1 must not mark any T row as passed beyond the scope above.

## 9. Test and tooling rules (apply to every task)

**Database tests use a disposable migrated PostgreSQL 16 database, never the normal dev DB (`crm_dev`) or the VPS.** The P0-31 incident happened because an env string was not word-split by zsh, so `scripts/db-migrate-local.js` fell back to `.env` and reached the dev DB. Rules:
- Pass **every** variable inline on the same command line. Never build an env string (`E="A=1 B=2"; env $E …` does not split in zsh). Set unwanted DB variables to the empty string so dotenv cannot fill them from `.env` (dotenv never overrides a variable that is already set, even empty).
- Assert the target before running anything that writes.
- Use the native tools at `/opt/homebrew/opt/postgresql@16/bin` (the default shell `psql` is 14) and Node 24.

```zsh
# One-time disposable cluster (loopback only), in a scratch directory
PG16=/opt/homebrew/opt/postgresql@16/bin
WORK=$(mktemp -d)
$PG16/initdb -D "$WORK/data" -U comm_admin --auth=trust -E UTF8
$PG16/pg_ctl -D "$WORK/data" -o "-p 55432 -c listen_addresses=127.0.0.1" -l "$WORK/pg.log" start

# Focused harness (creates and drops its own database/roles)
PATH="$PG16:$PATH" NODE_ENV=test LOCAL_POSTGRES_ADMIN_URL=postgresql://comm_admin@127.0.0.1:55432/postgres npx tsx scripts/communications-p0-isolation-check.ts --run --check-notification-ids

# Migrated smoke database
$PG16/createdb -h 127.0.0.1 -p 55432 -U comm_admin p1_smoke
$PG16/psql -h 127.0.0.1 -p 55432 -U comm_admin -d p1_smoke -Atc "select current_database(), inet_server_port()"   # must print p1_smoke|55432
PATH="$PG16:$PATH" NODE_ENV=test DATABASE_URL=postgresql://comm_admin@127.0.0.1:55432/p1_smoke DIRECT_DATABASE_URL=postgresql://comm_admin@127.0.0.1:55432/p1_smoke TENANT_DATABASE_URL= LOCAL_POSTGRES_ADMIN_URL=postgresql://comm_admin@127.0.0.1:55432/postgres BASE_SCHEMA_SQL_PATH=db-bootstrap/base-schema.sql REDIS_URL= node scripts/db-migrate-local.js

# Teardown
$PG16/pg_ctl -D "$WORK/data" stop && rm -rf "$WORK"
```

Record the generated DB/role count (`0:0` after cleanup), like P0.

**Dependencies:** adding a package means editing `package.json` (exact version, published at least two weeks earlier), running `npm run lockfile:update` (regenerates the lock outside the outer `crm-saas` workspace) and then **the owner runs the safe install** (the move-aside `npm ci` routine; a plain `npm install` in `crm/crm` hits the outer workspace). `npm run lockfile:check` must pass. P1 adds only `@aws-sdk/client-sesv2` and `@aws-sdk/client-sqs` (P1-3.0). No other new package; tests use dependency injection and local stand-in servers instead of mocking libraries.

**Standard verify set:** `npm test`, `npx tsc --noEmit -p .`, `npx tsc --noEmit -p apps/communications/tsconfig.json` (new), `npm run lint:crm` (extended to the new folders), `npm run lockfile:check`, `npm run env:check` (extended to the service's env file), the focused PG16 harness above.

**Records:** never write to git (the owner commits once at the end). Keep "implemented / tested / fixture-applied / normal-dev-applied / deployed / production-activated" separate in every entry.

## 10. Engineering choices (recorded; not owner decisions; object if needed)

| ID | Choice | Reason |
|---|---|---|
| E1 | One root `package.json`/lockfile for CRM, service and contracts. The service runs with `tsx` like the CRM worker; contracts resolve through a tsconfig path alias (`@comm/contracts/*` → `packages/communication-contracts/src/*`). No workspaces, Turborepo or new framework | P0 §2; one install routine for the owner; the outer `crm-saas` workspace globs do not match `crm/crm/apps` or `crm/crm/packages` |
| E2 | Platform auth/system mail uses a separate CRM-owned `PlatformMessageIntent`, not `CommunicationOutbox` | `CommunicationOutbox."tenantId"` is NOT NULL; P0 §2 and G2 §6 forbid a null-tenant business send |
| E3 | `CommunicationOutbox.dispatcher` decides which dispatcher owns a row (`LEGACY` = B10 worker, `COMM_SERVICE` = claim operation); B10 discovery adds `dispatcher='LEGACY'` | P0 invariant 3 "only one dispatcher generation owns a message during cutover" |
| E4 | Provider acceptance keeps the existing `SENT` status plus `acceptedAt`; new statuses only `UNKNOWN_ACCEPTANCE` and `EXPIRED`; delivery is a separate `deliveryState` | Minimal change for existing reports; acceptance is not delivery |
| E5 | Service writes are append-only: `comm.attempt` before the call, `comm.attempt_result` after it (unique per attempt). CRM keeps projection state in its own `CommunicationEventProjection` | G2 principle 4; the service has no UPDATE right; durable outcome even if the CRM call fails |
| E6 | Signing primitives move from `src/lib/server/comm-service-signature.ts` into the contracts package; the CRM file becomes a re-export so existing tests and imports are unchanged | The service must not import the CRM graph |
| E7 | Internal routes live in the existing web container (G2 §8); nonce store is a CRM table (G2 §8) | Already decided in G2 |
| E8 | Only central SES in P1, using the service's own AWS identity; the "resolve connection credential" and "file content" operations (G2 §4.2) wait for P2/P4 | Nothing in P1 needs them |
| E9 | A dedicated `comm-redis` container (Redis 7, AOF, `maxmemory` with `noeviction`, own password, own network) instead of the shared Redis | Spec §3 (no-eviction queue Redis); least privilege: the shared Redis password would let the service enqueue CRM jobs |
| E10 | The service pulls work with the signed `claim` operation; the CRM never writes into the comm Redis | One durable authority (SQL); Redis loss only delays work |
| E11 | Tests inject an SES/SQS client interface; SDK wiring is proven by smokes against local stand-in HTTP servers (the `scripts/s3-storage-smoke.ts` pattern) | No mocking-library dependency; Docker is unavailable locally |
| E12 | New native checks extend the existing PG16 harness (`scripts/lib/comm-*.ts` called from `scripts/communications-p0-isolation-check.ts`) rather than adding a second harness | One CI step; preserves every P0 check |
| E13 | P1 system templates are code-defined and versioned in the CRM (template id + version stored on each intent); a Super Admin editor comes with the template editor (D07, P3). Tenant-branded auth mail waits for verified tenant domains (P2) | Spec §9 allows platform default sender until tenant verified |
| E14 | SNS envelope checks: exact `TopicArn`, account and region; SES `mail.tags` and configuration set must match; SNS signature v2 verified with certificates fetched only from `sns.ap-south-1.amazonaws.com` and cached | Spec §10 plus defense in depth (the queue policy already restricts the sender) |
| E15 | Operational alerts in P1 use CloudWatch alarms (runbook Step 4.5) and the existing system-health view. In-app platform notices would need a new A03 source kind, which is a contract change and is not part of P1 | A03 v1 accepts only USAGE_LIMIT/MODULE_TRIAL |
| E16 | If native SES tenants are available in ap-south-1, platform traffic uses a dedicated platform SES tenant (spec §7 Step 6); otherwise it sends without `TenantName` and the runbook records why | Separates platform reputation handling from future tenant pauses |
| E17 | SYSTEM mail (security notices) uses the `transactional` workload with platform scope; only AUTHENTICATION gets reserved capacity | Spec §3 reserves for authentication |

## 11. Decisions for the owner (ask one at a time, in this order; recommended option first)

Each question is asked once, when its work package is next; the answer is recorded in HANDOFF/LEDGER and not re-asked. Already decided and **not** to be re-asked: spec order (P0-28), go-live after P0–P3 (P0-28), AWS S3 Mumbai in the same account as SES with separate buckets/keys (P0-35), Group 2 split model / signed requests / `crm_app` hardening before go-live (P0-33). SES region: Mumbai is assumed from the spec and P0-35; the runbook verifies feature availability, and only a failed verification would turn it into a question.

**Q1 — Who performs the manual AWS steps, and when do we request SES production access?** (blocks WP-11; needed first)
- **(a) Recommended:** the owner performs every console step in [p1-5](p1-5-aws-runbook.md) from an MFA-protected admin identity (never root). Engineering supplies the checklist and reviews the pasted read-only outputs. Request production access only after the dark deploy has passed the simulator acceptance and the controls it describes are real (spec §7 Step 3: "do not claim controls implemented until they actually are").
- (b) The owner creates the account and an engineering-operator IAM admin with MFA, who performs the steps. Same timing.
- (c) Request production access early, describing only today's planned platform mail. Faster, but approval could be refused or need a second, re-described request when tenant email arrives.

**Q2 — How are non-production SES sends isolated from production?** (blocks WP-7 smokes against real AWS and WP-11)
- **(a) Recommended:** a separate small dev/test AWS account that stays in the SES sandbox permanently, so it can only reach the simulator and verified addresses. Its own SNS/SQS and IAM; no production keys on any laptop.
- (b) Same account, but a second region left in sandbox (sandbox status is per region), with IAM users restricted to that region.
- (c) Same account and region with `unnatify-dev-*` resources and the application recipient allowlist only (spec allows this, weakest isolation).

**Q3 — How does the VPS hold AWS credentials?** (blocks WP-7, WP-11 Step 5)
- **(a) Recommended:** separate restricted IAM users per role (platform-send, event-consumer; provisioning comes in P2), access keys in Docker secret files with owner-only permissions, rotated at least every 90 days with the rotation steps in p1-5. Simple for a single VPS with one operator.
- (b) IAM Roles Anywhere with a private CA: short-lived credentials, more secure, but certificate issuance/renewal must be operated.
- (c) One IAM user for everything. Not recommended: it breaks the spec's separation of send and event-consumer credentials.

**Q4 — Which platform sending subdomains?** (blocks WP-10 templates, WP-11 Step 2)
- **(a) Recommended:** `auth.<crm-domain>` for authentication mail and `notify.<crm-domain>` for system notices (spec §7 Step 2), with custom MAIL FROM `bounce.auth.<crm-domain>` / `bounce.notify.<crm-domain>`. The CRM is served at `app.unnatify.com` (Caddyfile comment), so presumably `auth.unnatify.com` and `notify.unnatify.com`; input I1 confirms the apex domain.
- (b) One subdomain for both (for example `mail.unnatify.com`): fewer DNS records, but auth and notices share reputation and a configuration set.
- (c) The apex domain itself: not recommended; mixes platform mail with company mailboxes and their DMARC policy.

**Q5 — What "From" name, addresses and Reply-To do system emails use?** (blocks WP-10)
- **(a) Recommended:** `Unnatify <no-reply@auth.unnatify.com>` for authentication, `Unnatify <notifications@notify.unnatify.com>` for security/system notices, Reply-To set to a real monitored support mailbox (D05; input I4). No Reply-To if no mailbox exists.
- (b) Same addresses, no Reply-To at all.
- (c) Keep the current `SYSTEM_EMAIL_FROM` value (example `Unnatify <no-reply@unnatify.com>`), which is on the apex domain and conflicts with Q4(a).

**Q6 — "OTP/reset/invite": there is no invitation email and no email OTP today. What does P1 build?** (blocks WP-10; affects exit evidence 1)
- **(a) Recommended:** add an **invitation email** (an admin can choose "email an invitation" when creating a user; a single-use set-password link that reuses the reset-token hashing/one-time/session rules, default expiry 72 hours, resend allowed). Keep the admin-set password path. **No email OTP**: TOTP stays the second factor, and the OTP exit item is recorded as "not a product flow" (spec §9 forbids unrelated auth redesign).
- (b) Invitation email **and** an email OTP (for example as a sign-in verification step): larger auth change, needs its own rate limits and abuse controls.
- (c) Neither: only migrate the existing reset link and MFA-change notice; invite/OTP evidence recorded as "no such flow".

**Q7 — Do the existing system emails (password reset, MFA-change notice) move to SES in P1, or stay on the current SMTP path until P2?** (blocks WP-12 c–e)
- **(a) Recommended:** move in P1, after production access, through the staff canary; SMTP kept only as a temporary rollback for an agreed window (suggest 14 days) and then removed. This is what spec §20/§9 place in P1 and what the P1 exit requires.
- (b) Build and verify the SES path in P1 (simulator and staff canary only) but leave everyone else on SMTP until P2 ships. Lower risk now, but P1 exit 5 stays open.
- (c) Switch everyone at once with no canary. Not recommended (spec §9 requires a canary).

**Q8 — How much SES capacity is reserved for authentication mail?** (blocks WP-6)
- **(a) Recommended:** reserve the larger of 1 message/second or 20% of the account's `MaxSendRate`, and 10% of the rolling 24-hour quota, for the auth workload. No other workload can use the reserve; auth may use all capacity. Revisit with group 4/T28 measurements and the real quota.
- (b) A fixed 2 messages/second and 1,000 messages/24 h reserved.
- (c) 50% of rate and quota until business email exists (P2), then lower. Simple now but needs a second change later.

> **Owner answers (2026-12-13):** Q1 (a), Q2 test in production (simulator/staff allowlist, separate configuration set `unnatify-prod-platform-test`; no separate account), Q3 (a), Q4 (a) `auth.unnatify.com` / `notify.unnatify.com`, Q5 (a), Q6 (a), Q7 (a), Q8 (a). Details in [LEDGER.md](LEDGER.md). Do not re-ask.

### Inputs needed (facts, not decisions; ask when the related step is next)

| ID | Input | Needed for |
|---|---|---|
| I1 | CRM apex domain, the DNS provider and who can edit records (DKIM CNAMEs, MAIL FROM MX/SPF, DMARC) | Runbook Step 2, Q4 |
| I2 | Is `SYSTEM_SMTP_HOST` configured on the VPS today, and with which provider? (Without it, "Forgot password?" is hidden.) | Cutover plan, rollback window |
| I3 | Email address(es) for AWS budget and CloudWatch alarm notifications, and the named incident owner | Runbook Steps 1 and 4.5 |
| I4 | A monitored support mailbox for Reply-To, if any | Q5 |
| I5 | Public website, privacy policy and acceptable-use URLs; forecast daily auth/system email volume | SES production access request |
| I6 | AWS account ID(s) once created (never credentials) | Runbook inventory, IAM policies |

## 12. What P0 still lacks that P1 depends on (honest list)

- **Platform-wide audit** (group 1): there is no durable audit for null-tenant actors/targets. P1 needs it for intent creation on platform users, Super Admin route changes and manual resolution of unknown acceptance. If group 1 closes without it, P1 must design a narrow platform audit writer first and get it approved; it cannot reuse `writeAuditRow` as is.
- **Credential reference/rotation contract** (group 5): needed for the signing key, AWS keys and `comm_service` password. Today there is only the env-file pattern.
- **Measured budgets** (group 4): every container/pool/Redis number in P1 is a placeholder until then.
- **Backup/restore** (group 6): required before the first P1 production migration and before cutover.
- **Release artifact** (group 3): P1's second image and CI steps need a green baseline and the owner's commit.
- **`crm_app` hardening** (group 2 remainder, go-live gate): the CRM operations run under the current superuser `crm_app` until then. The G2 split still protects CRM data from the service, but the CRM side is not least-privilege yet. When the hardening release happens, the CRM role needs explicit SELECT on `comm` tables and access to the new platform tables; P1 must list those grants for it.
- **PUBLIC `TEMP` default** (G2 §3): the `comm_service` role keeps `TEMP` until the hardening release revokes it from PUBLIC. Recorded, not fixed by P1.
- **B10 limits**: the legacy worker can still duplicate an externally accepted message after a crash. P1 does not change that for tenant mail (it stays on B10 until P2).
