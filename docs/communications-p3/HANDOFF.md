# Communications P3: handoff

**Last updated:** 15 December 2026 (pre-commit records update). **State:** P3 is **implemented locally and locally tested** (WP-3A…WP-3P, migrations 0186–0203 without 0192, plus 0204). It had **one independent review**, shared with P2 ([P2-P3-REVIEW.md](../communications-p2/reports/P2-P3-REVIEW.md)), and its findings were fixed locally ([P2-P3-REVIEW-FIXES-REPORT.md](../communications-p2/reports/P2-P3-REVIEW-FIXES-REPORT.md)). **The fixes were not re-reviewed.** The final CI-like gate failed on its first run, was fixed, and **passed locally on its re-run (CI `database` job emulated, not run on GitHub)** ([FINAL-GATE-REPORT.md](../communications-p2/reports/FINAL-GATE-REPORT.md), [FINAL-GATE-FIXES-REPORT.md](../communications-p2/reports/FINAL-GATE-FIXES-REPORT.md)). **Nothing is committed, deployed or integration tested.** Every migration is applied only to disposable PostgreSQL 16 clusters. Nothing reached SES or AWS: the only SES used was the local stand-in. The source of truth is [LEDGER.md](LEDGER.md) (P3-01…P3-22) and, for the gate, the [P2 ledger](../communications-p2/LEDGER.md). Where this file and a ledger disagree, the ledger wins.

**Owner scope decision (13 Dec 2026):** nothing is committed or pushed until clients can send email from their own domains **and full P3 campaigns** work. That build is now done locally. **The owner commits P0–P3 and the tenant-branding slice once, together.**

**Upstream state:** P0 engineering is done locally, but P0 exit is incomplete ([P0 handoff](../communications-phase-0/AGENT_HANDOFF.md) §8). P1 is implemented locally and locally tested, reviewed once (CRM side), with the fixes not re-reviewed ([P1 handoff](../communications-p1/HANDOFF.md)). P2 is implemented locally and locally tested, reviewed once together with P3 ([P2 handoff](../communications-p2/HANDOFF.md)).

## Read first

1. [LEDGER.md](LEDGER.md): P3-01…P3-22 (decisions, slices, evidence).
2. The P2 ledger's 2026-12-14 review and review-fix entries and the two 2026-12-15 gate entries.
3. [P3_PLAN.md](P3_PLAN.md). The plan text predates the decisions; where it differs (P3-Q2, Q4, Q7, Q11, Q14, Q16, own tracking instead of SES tracking), the ledger wins.
4. The WP reports in [reports/](reports/), and the combined release runbook [RELEASE_RUNBOOK_P2_P3.md](../communications-p2/RELEASE_RUNBOOK_P2_P3.md) with [EXIT_EVIDENCE.md](../communications-p2/EXIT_EVIDENCE.md) (written 14 Dec; parts of it are now stale, see "Records that are behind" below).
5. The full [approved specification](../Unnatify_Communications_Engineering_Spec.md) (D01–D23 and T01–T30 stay mandatory) and the [G2 design](../communications-phase-0/G2_SERVICE_PRINCIPAL_DESIGN.md).

## Status (2026-12-15)

Vocabulary: **planned → implemented locally → locally tested → reviewed → committed → deployed → integration tested → production accepted**. "Reviewed" means the code was in scope of the P2/P3 review (14 Dec). That review covered the execution engine (`communication-campaign-execution.ts`, `-run-control.ts`, `-followups.ts`), tracking (`comm-tracking*.ts`, `/t/c`, `/t/o`), the link catalogue, the sanitizer and preview builders, `automation-engagement.ts`, `contact-flag-intake.ts`, the analytics CSV, the import report, and migrations 0179–0203. It skipped the WP-3O pages, the tenant-branding slice and `apps/communications/**`. "Partly" means the migration was in scope but the service code was not listed. **No row is committed, deployed, integration tested or production accepted.**

| WP / slice | Status | Evidence | Notes / open |
|---|---|---|---|
| WP-3A campaign foundation (migration **0186**) | locally tested; partly reviewed | [WP-3A](reports/WP-3A-REPORT.md), P3-03, P3-05 | Roll forward only after 0186 (old image can't launch legacy campaigns). Legacy campaigns skip approval unless a review is requested; no self-approval. |
| WP-3B template catalogue (**0187**) | locally tested; partly reviewed | [WP-3B](reports/WP-3B-REPORT.md) | `sanitize-html`/Tiptap installed by the owner (P3-04). |
| WP-3C HTML pipeline and drag-and-drop builder (no migration; 0192 unused) | locally tested; sanitizer and previews reviewed | [WP-3C](reports/WP-3C-REPORT.md) | **No real-browser or mail-client check** (builder drag/keyboard/Tiptap; Outlook, Gmail, Apple Mail dark mode). |
| WP-3D audiences (**0189**) | locally tested; partly reviewed | [WP-3D](reports/WP-3D-REPORT.md) | CRM records only (Q16). Do Not Email excluded at expansion and at send. |
| WP-3E scheduling (**0190**) | locally tested; partly reviewed | [WP-3E](reports/WP-3E-REPORT.md) | Recurring submit was enabled later by WP-3O; the WP-3E/3F native suites ran in the final gate. |
| WP-3F campaign execution (**0196**) | reviewed (fixes not re-reviewed) | [WP-3F](reports/WP-3F-REPORT.md), P3-11 | Bulk credit reservation adopted (owner-approved, P2 ledger 14 Dec). Not run: load beyond the WP-3P runs. |
| WP-3G dry run / estimate | locally tested; not reviewed | [WP-3O](reports/WP-3O-REPORT.md) | Read-only estimate API. |
| WP-3H approvals (**0193**) | locally tested; partly reviewed | [WP-3H](reports/WP-3H-REPORT.md) | Off by default (Q4); new email campaigns only. Not done: binding requests to the snapshot membership hash. |
| WP-3I A/B tests and resends (**0200**) | reviewed (fixes not re-reviewed) | [WP-3I](reports/WP-3I-REPORT.md), P3-13 | Per-run budget family (P3-12). Unlimited resends (Q11). |
| WP-3J email routing rules (**0201**) + WP-3L tracking hook | locally tested; partly reviewed | [WP-3J](reports/WP-3J-REPORT.md) | Mixed-rule bulk sends refused `SENDER_ROUTING_AMBIGUOUS` (follow-up: split them). |
| WP-3K reputation and warm-up (**0191**) | reviewed (fixes not re-reviewed) | [WP-3K](reports/WP-3K-REPORT.md) | `COMM_REPUTATION_ENFORCE` stays **observe** until the owner switches it on. |
| WP-3L analytics, attribution, own tracking (**0199**) | reviewed (fixes not re-reviewed); final-gate fix R1 not reviewed | [WP-3L](reports/WP-3L-REPORT.md), [FINAL-GATE-FIXES](../communications-p2/reports/FINAL-GATE-FIXES-REPORT.md) §1 | R1 (daily rollups missed 00:00–00:30 IST) fixed and locally tested. **`COMM_CLICK_TRACKING` stays off** until the mail-client/scanner check. |
| WP-3M reduced: do-not-contact flags on import, lead API, website push (**0203**) | reviewed (fixes not re-reviewed) | [WP-3M](reports/WP-3M-REPORT.md) | P3M-F1 (import worker without workspace context) fixed. Form builder / marketplace endpoints don't map the flags; the API-keys page has no `contactFlags` switch. |
| WP-3N workflow integration (**0202**) | fallback reviewed; rest locally tested | [WP-3N](reports/WP-3N-REPORT.md) | `processDueAutomationJobs` tenant context is a phase F prerequisite. Unsubscribe triggers carry no campaign/link context. |
| WP-3O UI and navigation (+ read-only approved-template list) | locally tested; **not reviewed**, **no browser pass** | [WP-3O](reports/WP-3O-REPORT.md) (owner's browser checklist §9) | Not built: Super Admin stalled-runs list, held-run owner reassignment, tenant reputation panel, run-history read API. |
| WP-3P load and release evidence (+ migration **0204**) | locally tested (load run on the laptop against the stand-in) | [WP-3P-LOAD](reports/WP-3P-LOAD-REPORT.md), [WP-3P-FIXES](reports/WP-3P-FIXES-REPORT.md) | The full run used a frozen copy taken before review fix I-1, on Node 23.10; the reduced re-run after the F-fixes used Node 24. F3, F4, F5, F7, F11 fixed; F6 kept by the owner; F2 is a phase F prerequisite; F8, F10, F12 open. |
| Final-gate fix R2 (legacy campaign launch race, `marketing-communications.ts`) | locally tested; not reviewed | [FINAL-GATE-FIXES](../communications-p2/reports/FINAL-GATE-FIXES-REPORT.md) §1 | WP-3A guards unchanged. |
| P3-9 external recipients | not applicable (P3-Q16 (c)) | — | Recorded as "not in scope", not "passed". |
| P3-10 cross-account role / BYO SES | deferred (P2 Q12 (c)) | — | Recorded as "deferred", not "passed". |

**Final gate (re-run on one snapshot, 15 Dec, [P2 ledger](../communications-p2/LEDGER.md)):** tsc, typecheck:comm, lint:crm, lockfile, env:check pass. Full vitest 7,377 tests: 7,308 pass, **0 fail**, 69 DB-dependent skipped (run separately as native checks). CI emulation: migrate/seed/P0 isolation pass, smokes **108/108**, production build and a healthy start, API regression 168 calls with 0 failures. The first gate run had already passed all 45 native checks on fresh PG16 clusters, including the P3 smokes and e2e suites. **Limits:** CI steps were emulated locally, so watch the first real CI run; gitleaks v8.24.3 was not run itself; Docker image builds, Trivy, the voice-bot job, AWS, real DNS, real SES and browsers were not used.

## What is decided (do not re-ask; full list in [LEDGER.md](LEDGER.md) P3-01…P3-22)

- Spec order; go-live after P0–P3 (P0-28). Full P3 campaigns before the first push (13 Dec). BYO SES deferred and out of P3 (P2 Q12 (c)).
- **P3-Q1…Q17 (13 Dec):** start non-sending parts in parallel (Q1); no existing campaigns, so no legacy data migration (Q2); rights "Email campaigns: Manage" and "Approve", no self-approval (Q3); no approvals by default and no platform review (Q4); own block editor with a pinned rich-text editor and sanitised custom HTML (Q5); author-hosted https images until the scanner exists (Q6); open/click tracking on by default for marketing once the platform switch is on (Q7); 30-minute grace then skip, opt-in late send ≤ 24 h (Q8); snapshot for one-time, dynamic for recurring (Q9); author picks the A/B winner (Q10); unlimited resends (Q11); spec reputation thresholds, observe first, Super Admin restores (Q12); warm-up 500/day doubling, ≤ 30 % of the account quota (Q13); no default frequency limit (Q14); last eligible click within 7 days (Q15); no external recipients (Q16); Communications section in the navigation (Q17).
- Later: legacy campaigns skip approval unless requested (P3-03/05); approval rules apply to new email campaigns only (P3-10); budget cap per run (P3-12); F6 keep the full runtime-role check (P3-22); F11 throttling doesn't spend the attempt budget (P3-22).
- P2 decisions that bind P3: **do-not-contact flags replace per-purpose consent for sending** (supersedes Q8, 14 Dec); pilot Unnati Vidya on `unnatividya.com` (I1/I8), staff recipient `admin@unnatividya.com` (I9); no canary minimum duration; reputation enforcement owner-switched; I3 prices decided later.
- Engineering choices P3-E1…E17 in P3_PLAN §11 are recorded, not owner decisions.

## Open items

1. **Before the commit (owner):** run the move-aside `npm ci` once. The lockfile pins `unzipper` 0.12.5 (override for `exceljs`); local `node_modules` still holds 0.10.14:
   `cd /Users/arjunh/Documents/crm/crm && mv ../package.json ../package.json.hold; npm ci; mv ../package.json.hold ../package.json`
2. **P0 exit items** (P0 PROGRESS P0-41/P0-43): (1) owner commit + green CI; (2) deploy + G5 release steps 1–5; (3) busy-hours capacity snapshot; (4) restricted-login release B2-6 (with the consolidated P2/P3 grant list); (5) B07 notification window; (6) final evidence review. Open risk: uploaded files are not scanned.
3. **Owner preparation list:** see the [P1 handoff](../communications-p1/HANDOFF.md) open item 5, plus the P2/P3 runbook inputs (I6 values per workspace and the postal address, P3-I1 campaign forecast, P3-I5/P3-I6 privacy and legal wording).
4. **AWS approvals**, each asked separately when its phase is next: **A1** (topic policy for `unnatify-prod-tenant-*`), **A2** (provisioner IAM user, create + read only, **with `ses:PutEmailIdentityDkimAttributes` for the DKIM restart** and the WP-F amendment), **A3** (tenant send IAM user), **P3-AWS3** (quota increase before customer campaigns). P3-AWS1 optional; P3-AWS2 and P3-AWS4 not needed.
5. **Support mailbox** `support@unnatify.com` must exist and be monitored before any email carries it as Reply-To.
6. **Phase F prerequisites** (before `ENFORCE_TENANT_RLS=true` in production): F2 stored normalised email column; `processDueAutomationJobs` tenant context (G-W16); tenant `comm` policies are never needed, because G-W1 confirmed the tenant runtime gets no `comm` grant.
7. **Follow-ups (not built):** tenant-side UNKNOWN resolution action (F8, G-W17); splitting mixed-rule bulk sends; Super Admin stalled-runs list; held-run owner reassignment; tenant reputation panel; F8, F10 (bounded headroom source), F12 (weighted fairness); a message reference in the unsubscribe token for unsubscribe triggers; form builder / marketplace flag mapping; the API-keys `contactFlags` switch.
8. **Manual browser and mail-client checks:** the WP-3O checklist (§9), the WP-3C builder in a real browser, rendering in Outlook, Gmail and Apple Mail (dark mode), the preference page.
9. **`COMM_CLICK_TRACKING` stays off** until a manual check through real mail clients and corporate scanners passes (runbook Phase P).
10. **Reputation enforcement** stays in observe until the owner switches `COMM_REPUTATION_ENFORCE` on (Phase Q).
11. **I3 prices:** no price version is seeded, so billable client sends stay `PRICE_NOT_CONFIGURED` until the owner creates the first one.

## Next action

1. **Owner:** run the move-aside `npm ci` (above), then commit and push P0–P3 plus tenant branding in one commit.
2. **Watch the first real CI run**, especially the new steps: the `postgres-iso` service and "Native smokes on their own cluster", the tenant-branding step, the test-only keyring, `MODEL_SCORING_ENABLED` on start and regression, the 8 GB build heap, and gitleaks v8.24.3 with the new `.gitleaks.toml` allowlist. Record the result in the P2/P3 ledgers.
3. Complete the **P0 exit** items, then follow [RELEASE_RUNBOOK.md](../communications-p1/RELEASE_RUNBOOK.md) (amended 14 Dec for the combined release; migrations 0171–0205) and then [RELEASE_RUNBOOK_P2_P3.md](../communications-p2/RELEASE_RUNBOOK_P2_P3.md). Each production or AWS step needs its own owner approval. Campaign activation (Phase S) comes after the pilot's real DNS round trip, the tracking check and the reputation decision.
4. Engineering after the commit: the follow-ups above, and an independent re-review of the post-review fixes, the final-gate fixes, WP-3O and the service side if the owner wants one before activation (recommendation, not a decision).

## Records that are behind (read-only for this update)

- [EXIT_EVIDENCE.md](../communications-p2/EXIT_EVIDENCE.md) (14 Dec) still says no P2/P3 review has run, that recurring submit is refused, that G-W1 is undecided, and that the final gate is owed. The ledgers supersede it.
- [RELEASE_RUNBOOK_P2_P3.md](../communications-p2/RELEASE_RUNBOOK_P2_P3.md) "Owner inputs still needed" still lists I1, I8, I9, the canary minimum and the observe window; the P2 ledger (14 Dec) records answers for all five.
- [TENANT_BRANDING_HANDOFF.md](../TENANT_BRANDING_HANDOFF.md) still lists the Reports module-gate and `provider-secrets-at-rest` failures as blockers; both were fixed (P3 ledger P3-14, P2 ledger 14 Dec).

## Rules for whoever continues

- Never write to git; the owner commits once. Read-only git is fine.
- Never edit a `LEDGER.md` unless you are the coordinator.
- Database tests: disposable PostgreSQL 16 only, every variable inline on one command line, target asserted first (P1_PLAN §9).
- New dependency: edit `package.json` (exact version, at least two weeks old), run `npm run lockfile:update`; the owner runs the move-aside install. Never `npm install` or `npm ci` in `crm/crm`.
- No AWS, IAM, DNS or network action by engineering. No production change, and no production simulator run, without the owner's approval for that step.
- Do not modify or restart the independent `apps/unnatividya` website.
- Never put credentials, keys, connection strings or recipient data in docs, tests or logs.
- Never claim that native SES tenants isolate tenants' reputation or quota: the account's limits and reputation are shared.
- Keep the status vocabulary above. Never mark a whole requirement passed.
- At the end of each slice: update this file, give the coordinator the ledger text, update the P0 TRACEABILITY rows in P3_PLAN §9 and the P0 PROGRESS log.

## Links

This folder is linked from the [P0 handoff](../communications-phase-0/AGENT_HANDOFF.md), [P0 PROGRESS](../communications-phase-0/PROGRESS.md), [P0 TRACEABILITY](../communications-phase-0/TRACEABILITY.md), [NEXT_AGENT_PROMPT.md](../communications-phase-0/NEXT_AGENT_PROMPT.md), the [P1 handoff](../communications-p1/HANDOFF.md) and the [P2 handoff](../communications-p2/HANDOFF.md). The 13 Dec owner rulings (full P3 before the first push; BYO SES deferred) are in the P2 ledger and P3-01.
