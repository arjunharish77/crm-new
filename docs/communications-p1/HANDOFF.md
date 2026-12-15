# Communications P1: handoff

**Last updated:** 15 December 2026 (pre-commit records update). **State:** P1 is **implemented locally and locally tested** (WP-1 to WP-10, WP-12A, the P1-4.7 console with its manual-decision action, the simulator acceptance script, the release operation and the M-3 database claim fence; migrations 0171, 0172, 0175–0178 and 0183). The CRM side had **one independent review** ([P1-CRM-REVIEW.md](reports/P1-CRM-REVIEW.md)), and every finding was fixed locally, M-3 included. The later P2/P3 review ([P2-P3-REVIEW.md](../communications-p2/reports/P2-P3-REVIEW.md)) also read the P1 changes made after the first review (the `comm-claims.ts` rewrite, the release operation and M-10, migration 0183 and its readiness, the review fixes; the console resolution only skimmed). **Fixes made after a review were not re-reviewed.** The final CI-like gate for P0–P3 **passed locally on its re-run (CI job emulated)** ([FINAL-GATE-FIXES-REPORT.md](../communications-p2/reports/FINAL-GATE-FIXES-REPORT.md)). **Nothing is committed, deployed or integration tested.** No P1 migration has reached the normal dev database or the VPS. No P1 code has called AWS or sent an email. **P0 release exit: incomplete** (see the [P0 handoff](../communications-phase-0/AGENT_HANDOFF.md) §8). The source of truth is [LEDGER.md](LEDGER.md) and, for the gate, the [P2 ledger](../communications-p2/LEDGER.md). Where this file and a ledger disagree, the ledger wins.

**Owner scope decision (2026-12-13, [P2 ledger](../communications-p2/LEDGER.md)):** nothing is committed or pushed until clients can send email from their own domains **and full P3 marketing campaigns** work. That build is now done locally. **Combined release (2026-12-14):** the owner commits P0–P3 and the tenant-branding slice once, together, and the first deploy applies every pending migration (0171–0205); see the amendment before Phase B of [RELEASE_RUNBOOK.md](RELEASE_RUNBOOK.md). No P1 production step (runbook Phases B–K) happens before that commit and P0 exit. The coordinator's earlier risk notes stand: the uncommitted work has no off-laptop backup, and the first release is very large.

## Read first

1. [LEDGER.md](LEDGER.md): every entry from 2026-12-13 to the 2026-12-14 combined-release entry; then the P2 ledger's 2026-12-15 gate entries.
2. [P1_PLAN.md](P1_PLAN.md), starting with its "Amended after the AWS reconciliation" block. That block overrides the older text below it.
3. [RELEASE_RUNBOOK.md](RELEASE_RUNBOOK.md): dark-deploy procedure (Phases A–K), the 2026-12-14 combined-release amendment before Phase B, and gaps G-1 to G-17 with the dated gap-status table.
4. The WP reports in [reports/](reports/) for the package you are touching.
5. The full [approved specification](../Unnatify_Communications_Engineering_Spec.md). D01–D23 and T01–T30 stay mandatory.
6. The [P0 handoff](../communications-phase-0/AGENT_HANDOFF.md), the latest [P0 PROGRESS](../communications-phase-0/PROGRESS.md) entries and the owner-approved [Group 2 design](../communications-phase-0/G2_SERVICE_PRINCIPAL_DESIGN.md) (§4.1 amended for M-3).
7. Neighbouring phases: [P2 handoff](../communications-p2/HANDOFF.md), [P3 handoff](../communications-p3/HANDOFF.md) and the combined [RELEASE_RUNBOOK_P2_P3.md](../communications-p2/RELEASE_RUNBOOK_P2_P3.md).

## Status of every work package and slice (2026-12-15)

Vocabulary (P1_PLAN amendment): **planned → implemented locally → locally tested → reviewed → committed → deployed → integration tested → production accepted**. "Reviewed" means it was in scope of the first CRM-side review or the later P2/P3 review. Fixes made after a review were locally tested but **not re-reviewed**. The service side (`apps/communications/**`) was outside both reviews apart from consistency reads and the From-name encoding. No row is committed, deployed, integration tested or production accepted.

| WP / slice | Status | Evidence | Notes / open |
|---|---|---|---|
| WP-1 service foundation (contracts package, `apps/communications`, sender/events roles, `comm-redis`, Dockerfile stage, Compose profile `comm`) | locally tested; not reviewed | [WP-1](reports/WP-1-REPORT.md) | Docker build, `compose config` and bind mounts not validated (no Docker). Image built on the VPS (G-9 accepted). |
| WP-4 outbox lifecycle, platform intents/suppression/settings (**0171**) + B10 `dispatcher='LEGACY'` filter | reviewed | [WP-4/WP-2](reports/WP-4-WP-2-REPORT.md) | Fixture/disposable-DB applied only. |
| WP-2 `comm` schema, `comm_service` role via ops SQL (**0172**) | reviewed | [WP-4/WP-2](reports/WP-4-WP-2-REPORT.md) | Review I-3 fixed. G-17 (separate `comm_sender`/`comm_events` roles) open. |
| WP-3 signed internal API, durable nonce, ping, `deploy-communications.sh` | reviewed | [WP-3](reports/WP-3-REPORT.md) | I-4 and M-9 fixed. |
| WP-5 CRM operations (intent producer, claim, eligibility, payload, outcome, expiry/reconcile jobs, signed routes) | reviewed (twice for `comm-claims.ts`) | [WP-5](reports/WP-5-REPORT.md) | Claim code rewritten during P2 WP-J; the P2/P3 review verified it. |
| WP-5 claim `release` operation | reviewed in the P2/P3 review | [WP-5-RELEASE](reports/WP-5-RELEASE-REPORT.md) | M-10 and RELEASE-1 fixed. Auth intent → accepted p95 250–278 ms in the WP-3P load run (stand-in SES; laptop). |
| WP-6 dispatcher + distributed limiter | locally tested, wired; not reviewed | [WP-6](reports/WP-6-REPORT.md), [WIRING](reports/WIRING-WP7-WP8-REPORT.md) | Service alerts are logs only (G-10, before go-live). F7 pause-watch added by WP-3P fixes. |
| WP-7 SES adapter, failure taxonomy, send-mode guard | locally tested, wired; not reviewed | [WP-7](reports/WP-7-REPORT.md), [WIRING](reports/WIRING-WP7-WP8-REPORT.md) | Review I-2 fixed. F11: throttling no longer spends the attempt budget (P3-22). |
| WP-8 SQS intake, SNS validation, SES event normalization, pg `InboxWriter` | locally tested, wired; not reviewed | [WP-8](reports/WP-8-REPORT.md), [WIRING](reports/WIRING-WP7-WP8-REPORT.md) | G-4 (SHA256-only verifier after the SignatureVersion 2 switch) open. |
| WP-9 CRM projection + platform suppression (**0177**, **0178**) | reviewed | [WP-9](reports/WP-9-REPORT.md), [REVIEW-FIXES](reports/REVIEW-FIXES-REPORT.md) | WP-9 report §5's "quarantined rows never change a message" no longer holds (late suppression, I-1). 0177's tag index unused by timers (drop later). |
| WP-10 templates, invitation email, forced password change (**0175**) | reviewed | [WP-10](reports/WP-10-REPORT.md) | OTP is TOTP only (Q6). The demo partner's password is no longer flagged temporary (demo tooling only; product rule unchanged; final-gate fix R3). |
| WP-12A producer: reset/MFA notice/invitation on the intent path (**0176**), G-3 | locally tested; not reviewed | [WP-12A](reports/WP-12A-PRODUCER-REPORT.md) | Default route `PLATFORM_AUTH_EMAIL_ROUTE=smtp` (today's behaviour). |
| P1-4.7 platform email console (G-2) + manual-decision action | locally tested; console not reviewed, resolution skimmed | [P1-4.7](reports/P1-4.7-CONSOLE-REPORT.md), [P1-4.7-RESOLUTION](reports/P1-4.7-RESOLUTION-REPORT.md) | `ses_live_blocked` refusal not built. |
| Simulator acceptance script (G-1) | locally tested; not reviewed | [SIMULATOR-ACCEPTANCE](reports/SIMULATOR-ACCEPTANCE-REPORT.md) | Run in Phase H without `ooto`. Native 4/4 in the final gate. |
| Review fixes (I-1, M-1, M-2, M-4, M-5, M-6, M-8, M-9, RELEASE-1) | reviewed in the P2/P3 review | [REVIEW-FIXES](reports/REVIEW-FIXES-REPORT.md) | |
| **M-3 database claim fence (0183)** | reviewed in the P2/P3 review | [M3-FENCE](reports/M3-FENCE-REPORT.md) | G2 §4.1 amended. Release note: `comm-service-role.sh --check` must say READY (check 19). |
| M-7 retention | partly implemented locally (P2/P3) | P2 ledger I7, WP-K, WP-L, WP-3L | 2 years / raw SES events 90 days. Snapshot, history and analytics retention jobs exist. **No later entry records the owner-run purge path for the append-only `comm` tables** (to design with G2). |
| WP-11 AWS baseline | done by the owner in AWS, verified read-only by engineering | ledger "read-only verification…" | Closed for provisioning. **Two negative IAM tests still owed** (runbook Phase G). |
| WP-12 release (a) dark deploy + simulator acceptance, (c) staff canary, (d) cutover, (e) SMTP removal | planned | [RELEASE_RUNBOOK](RELEASE_RUNBOOK.md) (nothing run) | (b) SES production access was already granted before P1. |
| WP-13 evidence, traceability, P1 exit review | planned | | TRACEABILITY carries implemented-locally / locally-tested notes only. |
| Runbook gaps | G-1, G-2, G-3, G-8, G-14 closed locally; G-5, G-6, G-7 done; G-9 accepted | runbook gap-status table | Open: G-4, G-10, G-11, G-12, G-13, G-16 (none needed), G-17. |

P2 work recorded in this ledger (provisioner wiring) is tracked in the [P2 handoff](../communications-p2/HANDOFF.md).

**Latest broad evidence (final gate re-run on one snapshot, 15 Dec, [P2 ledger](../communications-p2/LEDGER.md)):** tsc, typecheck:comm, lint:crm, lockfile, env:check pass; full vitest 7,377 tests, 7,308 pass, **0 fail**, 69 DB-dependent skipped; CI emulation smokes 108/108, production build, healthy start, API regression 168 calls with 0 failures. From the first gate run: `test:comm` with PG + Redis 572 pass; roles smoke worlds A/B2/B1, operations check 60 scenarios, projection 19/19, console 23 checks, simulator acceptance native 4/4, nonce smoke, inbox writer 8/8, producer 120, WP-10 47, P0 isolation harness, `db-restricted-login-smoke.ts` (closing the earlier "world-B smoke with 0177" gap) all pass on fresh PG16 clusters. **Not run:** Docker/Compose, the real `comm-redis` container, real AWS (SES, SNS, SQS) from the application, GitHub Actions, gitleaks v8.24.3, and latency on real SES (the 5 s / 10 s targets were met only against the stand-in in the WP-3P load run).

**Production state (15 Dec 2026, ~21:45 IST):** P1 Phases A (A5 support mailbox still open, so no Reply-To), B, C, D, E, F, G, H and I done; K1 rehearsed. Phase H: simulator acceptance 4/4 PASS. Phase I: one real password-reset email to the owner's inbox through SES (accepted in 0.36 s, delivered, SPF/DKIM/DMARC pass, single-use link). Resting state: platform mail via SMTP (route `SMTP`, `PLATFORM_AUTH_EMAIL_ROUTE=smtp`), communications sender in `simulator`, events intake on. Status: deployed + integration tested (E–I); **not production accepted**. Next: Phase J staff canary, which needs the owner's written approval (date, window, staff list), then P1-4.9 cutover steps each with approval; in parallel the P2/P3 pilot runbook. Detail: [LEDGER.md](LEDGER.md) 2026-12-15.

## Open items

1. **Done:** the owner ran `npm ci`, committed and pushed (`fb122b0`, `11833f2`, `7eafaae`, `f0458a2`); CI green.
2. **P0 exit: recorded 15 Dec** ([P0 PROGRESS P0-44](../communications-phase-0/PROGRESS.md)): deployed `sha-7eafaae` (migrations 0170–0205 in production; P1 Phase B done inside the combined release), G5 steps 1–5, B2-6, B07. Condition: the 16 Dec manual restore test (B2-6 step 7). Group 4 numbers (A9) kept at the placeholders after the capacity snapshot. Open risk to raise at every release review: uploaded files are not scanned.
3. **Not yet reviewed:** the service side (`apps/communications/**`), WP-12A, the console (resolution only skimmed), the simulator script, and every fix made after a review, including the final-gate fixes. *Recommendation (not a decision):* an independent review of these before activation.
4. **Open gaps:** G-4, G-10 (service alerts are logs only; before go-live), G-11, G-12, G-13 (AWS CLI on the VPS), G-17 (decide before go-live). The two negative IAM tests (Phase G).
5. **Owner preparation list** (from [RELEASE_RUNBOOK](RELEASE_RUNBOOK.md) Phase A and the gap table; none blocks the commit):
   - A5 / **support mailbox**: create `support@unnatify.com`, confirm it receives outside mail, and name who reads it and how often. Until then, leave all Reply-To settings empty.
   - A6: a password-manager entry "CRM DB comm_service" with a fresh 48-hex-character password. Both IAM users' access keys are already confirmed saved.
   - A7: confirm the `unnatify-prod-alerts` email subscription is confirmed (not `PendingConfirmation`).
   - A8 / G-13: check that AWS CLI v2 is on the VPS and that `sesv2 send-email` supports `--tenant-name`.
   - A9: group 4 numbers from the busy-hours snapshot (replace the placeholders: `comm_service` connection limit 5, 512m / 0.75 CPU, comm Redis 128 MB). F6: measure the runtime-role check cost on the VPS.
   - A4 / A3: a backup plus a restore test, and a written release approval naming the commit, at release time.
   - G-8: a calendar reminder for **3 March 2027**; the comm AWS keys are due **13 March 2027**. In Phase C write each key file's `.created` date.
   - At the dark deploy: the read-back-verified SignatureVersion 2 switch (F3/F4). Before Phase J: written canary approval (date, window, staff list).
6. **AWS approvals for P2/P3** (not P1): A1, A2 (with the DKIM restart action), A3, P3-AWS3; see the [P2 handoff](../communications-p2/HANDOFF.md).
7. **Phase F prerequisites, follow-ups, manual browser and mail-client checks, `COMM_CLICK_TRACKING` off, owner-switched reputation enforcement, I3 prices:** listed in the [P2](../communications-p2/HANDOFF.md) and [P3](../communications-p3/HANDOFF.md) handoffs. For P1 specifically: a browser pass over the platform email console and the invitation / forced-change flows.
8. **Inputs:** I2 (SMTP is live), I4 (`support@unnatify.com`) and I6 (account 433464105528) are answered. I1, I3 and I5 are not recorded as answered; the incident owner (I3) is still unnamed.

## Owner decisions (all recorded in [LEDGER.md](LEDGER.md); do not re-ask)

- **Q1–Q8 (2026-12-13):** owner does the console steps (Q1 a). Test in production with the simulator/staff allowlist and configuration set `unnatify-prod-platform-test` (Q2). Separate IAM users, Docker secret files, 90-day rotation (Q3 a). `auth.unnatify.com` / `notify.unnatify.com` (Q4 a). From addresses (Q5 a). Invitation email, no email OTP (Q6 a). Move reset/MFA notice to SES with a staff canary, SMTP kept 14 days as rollback (Q7 a). Auth reserve (Q8 a).
- **AWS:** runbook approved with revisions. App-files disaster recovery = option C (versioning only). SES production access was already enabled. Application sending stays restricted to the simulator and staff allowlist until P1 controls and integration tests pass. `admin@unnatividya.com` is retained as an internal test identity. Auth reserve at current quotas: 3/s and 5,000 per 24 h, recomputed dynamically. Configuration-set naming `unnatify-prod-platform-*` / `unnatify-prod-tenant-*`. The AWS infrastructure is accepted as the verified baseline and **closed for provisioning** (no AWS change without explicit approval).
- **Reconciliation (four approvals):** P1 coding starts locally now. Forced password change in WP-10. `deploy/aws/p1/01–05` retired. AWS keys installed only at the dark deploy. Two-container runtime adopted.
- **Later the same day:** I4 Reply-To `support@unnatify.com` (the mailbox must exist and be monitored first). Forced password change kept for all three creation paths. Canary removal or a switch back to SMTP cancels pending SES intents. Invitations created while sending is off show "Invited (email not sent)". Latency targets, quota behaviours and the auth priority hold accepted as the P1 acceptance criteria. SNS SignatureVersion 2 switch approved **at the dark deploy only**. Communications image built on the VPS (G-9 accepted). I2: SMTP is live and stays as the comparison and route-back path through Phases I–K. **M-3: add the database claim fence** as its own tested step (migration 0183).
- **Retention (I7 / M-7, P2 ledger):** 2 years for snapshots, recipient addresses and per-message history; 90 days for raw SES events. Then delete or anonymise.
- **Scope (P2 ledger):** no commit or push until client-domain email and full P3 campaigns work (see the top of this file).
- **Later decisions (P1 ledger 2026-12-13/14):** latency targets, quota behaviours and the priority hold are the P1 acceptance criteria; M-3 fence approved and now built (0183); the manual-decision rulings for the console (`MANUAL_TREATED_AS_*` error codes, `acceptedAt` = decision time). **Combined release (2026-12-14):** P0–P3 and tenant branding in one commit and one deploy; roll forward only after 0186/0195/0197.
- **Final-gate rulings (P2 ledger 2026-12-15):** `unzipper` override to 0.12.5 instead of an audit exception; demo partner password not temporary (demo tooling only). F11 (P3 ledger): `SES_THROTTLED` is a hold code.

Still decided earlier (unchanged): spec order and go-live after P0–P3 (P0-28). AWS S3 Mumbai in the same account as SES (P0-35). Group 2 design (P0-33). Engineering choices E1–E17 in P1_PLAN §10.

## Next action

1. **Owner:** run the move-aside `npm ci` (open item 1), then commit and push P0–P3 plus tenant branding in one commit.
2. **Watch the first real CI run** (the gate changed `ci.yml`: own-step smokes on a `postgres-iso` service, a test-only keyring for the production start, `MODEL_SCORING_ENABLED` on start and regression, an 8 GB build heap; `.gitleaks.toml` allowlist entries for 22 false positives, checked with gitleaks 8.30.1, not the pinned v8.24.3). Record the result in the ledgers.
3. Complete the **P0 exit** items, then run this folder's [RELEASE_RUNBOOK.md](RELEASE_RUNBOOK.md) Phases A–K (amended for the combined release: Phase B applies 0171–0205, roll forward only, Caddy validate and reload once), followed by [RELEASE_RUNBOOK_P2_P3.md](../communications-p2/RELEASE_RUNBOOK_P2_P3.md). Each phase needs its own owner approval; Phases H–J wait for the deploy and the canary approval.
4. Engineering after the commit: the open gaps above, the review recommendation, and the P2/P3 follow-ups.

## Rules for whoever continues

- Never write to git; the owner commits once (P0–P3 are now built locally). Read-only git commands are fine.
- Database tests: a disposable migrated PostgreSQL 16 database only, every variable passed inline on one command line (zsh does not word-split an env string), target asserted first. Recipe in [P1_PLAN §9](P1_PLAN.md#9-test-and-tooling-rules-apply-to-every-task).
- New dependency: edit `package.json`, run `npm run lockfile:update`, then the owner runs the move-aside install. Engineering never runs `npm install`/`npm ci` in `crm/crm`.
- No AWS, DNS or network action by engineering. No production change without the owner's explicit approval for that step. AWS is closed for provisioning.
- No non-simulator send before P1 acceptance. The application's send-mode guard (default `off`) is the only barrier now that the SES sandbox is gone.
- Do not modify the independent `apps/unnatividya` website or restart it; do not touch its `ZEPTOMAIL_*` settings.
- Keep the status vocabulary above. Generated code is never "done". Do not claim readiness from a narrow passing test.
- Never edit a `LEDGER.md` unless you are the coordinator.
- Before taking a migration number, run `ls migrations | tail -5`. In the tree on 15 Dec: 0171–0205, 33 files (0174 and 0192 unused); the next free number is 0206.
- At the end of each slice: update this file's status table and next action, append to [LEDGER.md](LEDGER.md) (coordinator only), and update the affected P0 TRACEABILITY rows (D01, D02, D03, D05, D09, D15, D23; T01, T03, T05, T06, T07, T08, T25, and partial T26/T28/T29) without marking a whole requirement passed.
