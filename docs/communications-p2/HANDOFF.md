# Communications P2: handoff

**Last updated:** 15 December 2026 (pre-commit records update). **State:** P2 is **implemented locally and locally tested** (WP-A…WP-O, the domain-setup slice, provisioner wiring, DKIM restart, do-not-contact flags; migrations 0173 and 0179–0197, plus 0205). It had **one independent review**, shared with P3 ([P2-P3-REVIEW.md](reports/P2-P3-REVIEW.md): 0 Critical, 4 Important, 10 Minor). All 14 findings were fixed locally ([P2-P3-REVIEW-FIXES-REPORT.md](reports/P2-P3-REVIEW-FIXES-REPORT.md)); **the fixes were not re-reviewed.** The final CI-like gate failed on its first run (three product failures and CI gaps), was fixed, and **passed locally on its re-run, with the CI `database` job emulated** ([FINAL-GATE-REPORT.md](reports/FINAL-GATE-REPORT.md), [FINAL-GATE-FIXES-REPORT.md](reports/FINAL-GATE-FIXES-REPORT.md)). **Nothing is committed, deployed or integration tested.** No AWS, IAM or DNS change has been made for P2; approvals A1–A3 are pending. The source of truth is [LEDGER.md](LEDGER.md). Where this file and the ledger disagree, the ledger wins.

**Owner scope decision (2026-12-13):** nothing is committed or pushed until clients can send email from their own domains **and full P3 marketing campaigns** work. That build is now done locally. The owner commits P0–P3 and the tenant-branding slice once, together (combined release, P1 ledger 2026-12-14).

**Upstream and neighbours:** P0 engineering is done locally; P0 exit is incomplete ([P0 handoff](../communications-phase-0/AGENT_HANDOFF.md) §8). P1: implemented locally and locally tested, CRM side reviewed once, fixes not re-reviewed ([P1 handoff](../communications-p1/HANDOFF.md)). P3: implemented locally and locally tested, reviewed with P2 ([P3 handoff](../communications-p3/HANDOFF.md)).

**Overnight UI work (16 Dec, uncommitted, locally tested):** piece 1 External push (URL sealed + masked, edit no longer wipes secrets), piece 2 Send email on lead/opportunity pages (server-side sanitising, both routes, e2e 18 checks), piece 4 import wizard (Leads/Opportunities → /dashboard/imports/new), piece 3 UI audit + batches A, B, C and the Integrations tabs. Reports in docs/ui-work-2026-12-16/. Final check: tsc, lint, env, lockfile, vitest 577/7,518, build all pass. Next: owner review → commit → deploy (no migrations) → rewrap → browser checks; Batch D items await owner decisions.

**Production state (16 Dec 2026, ~00:40 IST): LIVE.** Owner overrode the 22 Dec gate ("go live now"). Unnati Vidya sends from `admission@unnatividya.com` through its own SES tenant (route SES, rollback until 29 Dec; DKIM/SPF/DMARC pass; DMARC record added `p=none`). Platform sign-in/security/invitation mail on SES for all users. Tracking on, reputation observe, default price INR 0, SES quota increase requested. Pending: UNext onboarding (browser only, see LEDGER 16 Dec), quota approval follow-ups, support@unnatify.com + Reply-To, follow-ups in LEDGER.

**Production state (15 Dec 2026, ~22:35 IST, P2/P3 pilot):** owner decision: P2/P3 preparation runs during the P1 Phase J canary (15–22 Dec); client-domain sends (M5+), routing (M6) and campaigns (S) wait until J closes cleanly. Done: A5/K1 isolation re-run (89 tables, 0 failing); A2 provisioner user + inline policy + key (9/9 negative tests denied) **plus managed policy `unnatify-prod-comm-provision-tenant-create`** (GetTenant/CreateTenant authorise against `*` before the tenant exists; the inline policy hit the 2,048-character limit); A1 topic statement `AllowSesTenantConfigSets`; E1 provisioner key file; G1–G3 (UNext has three email modules ENABLED by owner choice, recorded); H1 jobs clean; M1 provisioning on + Email domains for Unnati Vidya; **"Retry setup" for FAILED domains** built, tested, committed (`f9d9b59`) and deployed; `unnatividya.com` **AWAITING_DNS**, SES tenant ACTIVE, all 5 DNS records FOUND, SES verification pending. Later the same night: SES verified the domain; M3 configuration sets READY (tx, mkt; AWS read-back clean); A3 tenant-send user (negative tests pass) + E2 key file; M4 complete (sender `admission@unnatividya.com`, defaults, postal address, I3 = INR 0 for Unnati Vidya only, 10,000 credits/month, all five email features incl. Campaigns by owner choice; checklist "Ready to send" 7/7). Next: daily P1 J3 checks until 22 Dec; then M5 (check no queued/scheduled campaigns first) and M6, then Phase S, each with approval. Detail: [LEDGER.md](LEDGER.md) 2026-12-15.

## Read first

1. [LEDGER.md](LEDGER.md): every entry from 2026-12-13 to the two 2026-12-15 gate entries.
2. [RELEASE_RUNBOOK_P2_P3.md](RELEASE_RUNBOOK_P2_P3.md) (combined P2 + P3 + branding release) and [EXIT_EVIDENCE.md](EXIT_EVIDENCE.md) (written 14 Dec; partly stale, see "Records that are behind").
3. [P2_PLAN.md](P2_PLAN.md) and [p2-1-tenant-domains.md](p2-1-tenant-domains.md). The plan text predates the decisions; where it differs (notably Q8, Q11, Q12, I8), the ledger wins.
4. The reports in [reports/](reports/), especially the review, review fixes and the two gate reports.
5. The full [approved specification](../Unnatify_Communications_Engineering_Spec.md) (D01–D23 and T01–T30 stay mandatory), the [G2 design](../communications-phase-0/G2_SERVICE_PRINCIPAL_DESIGN.md) and the [G5 contract](../communications-phase-0/G5_CREDENTIAL_CONTRACT.md) §3.7.

## Status (2026-12-15)

Vocabulary (as in P1): **planned → implemented locally → locally tested → reviewed → committed → deployed → integration tested → production accepted**. "Reviewed" means in scope of the P2/P3 review on 14 Dec. That review covered `comm-send-intent.ts`, `comm-credits.ts`, `comm-preferences.ts`, `contact-flags*.ts`, `comm-sent-snapshots.ts`, `comm-email-routing-send.ts`, the routed path in `communications.ts`, `comm-domain-provisioning.ts`, `comm-reputation.ts`, `comm-credit-reconcile.ts`, `comm-timeline.ts`, `comm-message-history.ts`, `comm-email-reports.ts` and migrations 0179–0197. It skipped `apps/communications/**` (apart from the From-name encoding), the tenant-branding slice and the WP-3O pages. **No row is committed, deployed, integration tested or production accepted.**

| WP / slice | Status | Evidence | Notes / open |
|---|---|---|---|
| Domain-setup slice (WP-B, reduced WP-C/D/E; migration **0173**; 0174 unused) | locally tested; provisioning code reviewed | [DOMAIN-SETUP](reports/DOMAIN-SETUP-REPORT.md) | Default limit 3; REMOVAL_REQUESTED counts toward it. |
| Provisioner wiring (`communications-provisioner`) | locally tested; service side not reviewed | [PROVISIONER-WIRING](reports/PROVISIONER-WIRING-REPORT.md) | Dark unless `COMM_SERVICE_ENABLED`, `COMM_TENANT_PROVISIONING_ENABLED` and `COMM_PROVISIONING_API_ENABLED`. Docker not validated. |
| DKIM verification restart + provisioning leases on the DB clock | locally tested; not reviewed (built alongside the review) | [DKIM-RESTART](reports/DKIM-RESTART-REPORT.md) | Needs `ses:PutEmailIdentityDkimAttributes` in A2 (G-W6 closed). Provisioner needs outbound DNS. |
| Public Suffix List normalizer (`tldts` 7.6.3) | locally tested | ledger 13 Dec | Owner ran the install. |
| WP-A gates and emergency stop (**0179**) | locally tested; partly reviewed (migration; gate calls on the send path) | [WP-A](reports/WP-A-REPORT.md) | Claim half wired in WP-J. |
| WP-F tenant configuration sets, tenant send identity (**0184**) | locally tested; partly reviewed (migration) | [WP-F](reports/WP-F-REPORT.md) | Real AWS needs A1 and A3; real SES shapes not validated. |
| WP-G senders (**0180**) | locally tested; partly reviewed (migration; resolver calls on the send path) | [WP-G](reports/WP-G-REPORT.md) | |
| WP-H recipients, preferences, suppression, unsubscribe (**0181**) | reviewed (fixes not re-reviewed) | [WP-H](reports/WP-H-REPORT.md) | Per-purpose consent no longer decides sending (owner, 14 Dec); tables kept. |
| WP-I credits ledger (**0182**) + bulk reservation | reviewed (fixes not re-reviewed) | [WP-I](reports/WP-I-REPORT.md) | **No price seeded (I3):** billable sends fail closed `PRICE_NOT_CONFIGURED`. |
| WP-K sent-content snapshots, G5 encryption, retention (**0185**) | reviewed (fixes not re-reviewed) | [WP-K](reports/WP-K-REPORT.md) | Retention 2 years (I7; the report's "1 year" text is superseded). |
| WP-J guarded send intent, tenant claim/payload/outcome (**0188**) | reviewed (fixes not re-reviewed) | [WP-J](reports/WP-J-REPORT.md) | `comm-claims.ts` rewrite verified by the review. |
| WP-L timeline, history, realtime, notifications (**0194**) | reviewed (fixes not re-reviewed) | [WP-L](reports/WP-L-REPORT.md) | Cards show no subject (encryption decision). |
| WP-M reports, Email setup, Email health | reviewed (fixes not re-reviewed) | [WP-M](reports/WP-M-REPORT.md) | Scheduled email reports not wired into report schedules. |
| WP-N per-tenant move to SES (**0195**) | reviewed via the routed path (fixes not re-reviewed) | [WP-N](reports/WP-N-REPORT.md) | BLOCKED is final (no break-glass reopen, G-W5). |
| Do-not-contact flags (**0197**) | reviewed (fixes not re-reviewed) | [DNC-FLAGS](reports/DNC-FLAGS-REPORT.md) | Bulk changes don't fire lead-updated automations/webhooks. |
| Review fixes I-1…I-4 + 10 Minor (**0205**) | locally tested; **not re-reviewed** | [P2-P3-REVIEW-FIXES](reports/P2-P3-REVIEW-FIXES-REPORT.md) | G-W1 confirmed (tenant runtime gets no `comm` grant; `comm.*` reads on the CRM owner pool); G-W2 closed (one append-only list of 18 tables). |
| WP-O release prep (combined runbook, isolation check, exit evidence) | written; isolation check locally tested | [RELEASE_RUNBOOK_P2_P3](RELEASE_RUNBOOK_P2_P3.md), [EXIT_EVIDENCE](EXIT_EVIDENCE.md) | Nothing in the runbook has been run. Isolation: 89 tables, 0 failures without the reader grant. |
| Final CI-like gate + fixes (R1–R3, CI gaps C1–C5) | **passed locally on re-run (CI job emulated)**; fixes not reviewed | [FINAL-GATE](reports/FINAL-GATE-REPORT.md), [FINAL-GATE-FIXES](reports/FINAL-GATE-FIXES-REPORT.md) | `ci.yml`, `.gitleaks.toml`, `unzipper` override changed. Watch the first real CI run. |

**Latest evidence (final-gate re-run on one snapshot, 15 Dec, ledger):** tsc, typecheck:comm, lint:crm, lockfile, env:check (70 + 30) pass. Full vitest 7,377: 7,308 pass, **0 fail**, 69 DB-dependent skipped. CI emulation: `db:setup`/migrate/check-migrations, seed, P0 isolation harness pass; smokes **108/108** (103 in the loop, 5 in their own steps); production build (8 GB heap) and a healthy app + worker start with a test-only keyring; API regression 168 calls, 0 failures. `npm audit --omit=dev --audit-level=high` clean on a copy of the new lockfile (5 pre-existing moderate). From the first gate run on the same tree (no `src/` change before the fixes): migration chain empty → 0205 and 0170 → hardened → 0171–0205 by the non-superuser owner, HARDENED with all 20 checks; **all 45 native checks** on fresh PG16 clusters; `test:comm` with PG + Redis 572 pass. **Not run:** GitHub Actions itself, gitleaks v8.24.3 (8.30.1 used), Docker image builds, Trivy, voice-bot pytest, the website job beyond eslint, AWS, real DNS, real SES, browsers. Local `node_modules` still has `unzipper` 0.10.14 until the owner's `npm ci`.

## What is decided (do not re-ask)

- Spec order; go-live after P0–P3 (P0-28). **Scope:** no commit or push until client-domain email and full P3 campaigns work (13 Dec). **Combined release:** P0–P3 and tenant branding in one commit and one deploy (14 Dec, P1 ledger).
- AWS account `433464105528`, region `ap-south-1`, one account for S3 and SES (P0-35, P1 Q1). Separate restricted IAM users, keys in Docker secret files, 90-day rotation (P1 Q3). Tests in the production account with simulator/staff allowlist safeguards (P1 Q2). Customer configuration sets `unnatify-prod-tenant-*`. P1 AWS infrastructure closed for provisioning: no AWS change without explicit approval.
- Communications credit ledger with manual settlement, separate from partner invoices, no gateway (audit A01). G2 decisions 1–3; G5 Q1–Q5.
- **Q1–Q6 (domain slice):** build it locally; third container `communications-provisioner`; one provisioner IAM user, create/read only; Tenant Admin adds domains once the Super Admin enables the feature; verify the From domain with DKIM CNAMEs plus MX/SPF on `bounce.<domain>`; guided manual wizard.
- **Q7 (a)** shared plus opt-in personal senders; nobody sends as another user.
- **Q8 superseded (14 Dec):** **Do not Email / Call / SMS / WhatsApp flags** on each lead, default false; Do not Email blocks all email to that lead and is set automatically on unsubscribe, hard bounce and complaint on every lead with the same address; the other three are manual; editing per field permission, single and bulk.
- **Q9 (a)** 1 credit per SES-accepted recipient. **Q10 (a)** included → prepaid → capped postpaid. **Q11 (b)** included quota replaces `maxMonthlyMessages` on the new path. **Q12 (c)** no BYO SES. **Q13 (a)** snapshots in private S3 app-files storage, encrypted per object with the G5 keyring (14 Dec). **Q14 (a)** per-tenant move to SES with a 14-day rollback.
- **I2** domain limit 3. **I5** five starter purposes incl. `admissions_offers`. **I7** retention 2 years, raw SES events 90 days. **Erasure:** opt-outs kept as hashes. **Postal address** required before footer templates send.
- **Pilot (14 Dec):** I1 Unnati Vidya workspace; pilot and I8 round-trip domain `unnatividya.com` (DNS records added in the same zone as the independent website; the website itself is never modified); I9 `admin@unnatividya.com`; **no canary minimum duration**; **reputation enforcement owner-switched** (stays observe); **DKIM restart yes** (in A2, G-W6); **I3 prices decided later**.
- Coordinator rulings recorded in the ledger: G-W1 (no `comm` grant for the tenant runtime), B10 PAUSED holds email only, bulk credit reservation (owner said "apply it").
- Engineering choices E1–E15 in P2_PLAN §12 are recorded, not owner decisions.

## Open items

1. **Before the commit (owner):** run the move-aside `npm ci` once (lockfile pins `unzipper` 0.12.5):
   `cd /Users/arjunh/Documents/crm/crm && mv ../package.json ../package.json.hold; npm ci; mv ../package.json.hold ../package.json`
2. **P0 exit items:** (1) owner commit + green CI; (2) deploy + G5 release steps 1–5; (3) busy-hours capacity snapshot; (4) restricted-login release B2-6, using the runbook's consolidated P2/P3 grant list (`crm_app` gets the `comm` reader grant; the tenant runtime never does); (5) B07 notification window; (6) final evidence review.
3. **Owner preparation list:** the P1 list ([P1 handoff](../communications-p1/HANDOFF.md) open item 5) plus, for the pilot, I6 values (privacy URL, acceptable-use URL, support contact) and the workspace postal address; P3-I1 campaign forecast (sizes P3-AWS3); P3-I5/P3-I6 privacy and legal wording.
4. **AWS approvals** (each asked separately, when its phase is next): **A1** topic policy for `configuration-set/unnatify-prod-tenant-*`; **A2** provisioner IAM user `unnatify-prod-comm-provision`, create + read only, **including `ses:PutEmailIdentityDkimAttributes`** (DKIM restart) and the WP-F amendment, with its negative tests; **A3** tenant send IAM user `unnatify-prod-comm-send-tenant`; **P3-AWS3** quota increase before customer campaigns.
5. **Support mailbox** `support@unnatify.com`: create and monitor it before any email carries it.
6. **Phase F prerequisites** (before `ENFORCE_TENANT_RLS=true` in production): **F2** stored normalised email column (under RLS the `lower(btrim(email))` index is unusable); **`processDueAutomationJobs` tenant context** (G-W16); **tenant `comm` policies never needed** (G-W1 confirmed).
7. **Follow-ups (not built):** tenant UNKNOWN resolution action (F8, G-W17); splitting mixed-rule bulk sends; stalled-runs list; held-run owner reassignment; tenant reputation panel; F8, F10, F12; message reference in the unsubscribe token; form builder / marketplace flag mapping; API-keys `contactFlags` switch. Smaller items in the ledger: refuse intents with `TENANT_SEND_DISABLED` while tenant dispatch is off; a "reputation inputs incomplete" notice; a native concurrent-budget race test; scheduled email reports; WP-H token message reference.
8. **Manual browser and mail-client checks:** preference page, Email setup, Email health, the timeline modal, received headers (SPF/DKIM/DMARC), plus the P3 lists.
9. **`COMM_CLICK_TRACKING` stays off** until the mail-client/scanner check (runbook Phase P).
10. **Reputation enforcement** is owner-switched (runbook Phase Q).
11. **I3 prices:** the owner creates the first price version in Platform admin › Email credits; until then billable sends stay blocked.

## Next action

1. **Owner:** `npm ci` (above), then commit and push P0–P3 plus tenant branding together.
2. **Watch the first real CI run** (new `postgres-iso` service and own-step smokes, test keyring, `MODEL_SCORING_ENABLED`, build heap, gitleaks v8.24.3 with the `.gitleaks.toml` allowlist). Record the result here and in the ledger.
3. After **P0 exit**: follow [RELEASE_RUNBOOK.md](../communications-p1/RELEASE_RUNBOOK.md) (amended for the combined release; Phase B applies 0171–0205; roll forward only), then [RELEASE_RUNBOOK_P2_P3.md](RELEASE_RUNBOOK_P2_P3.md) (Caddy, B2-6 grants, secret files after each AWS approval, dark deploy, jobs, pilot onboarding on `unnatividya.com`, real DNS round trip, isolation, tracking, reputation, first campaign). Each step needs its own owner approval.
4. Engineering after the commit: the follow-ups above; an independent re-review of the post-review and final-gate fixes and of `apps/communications/**` is recommended before activation (not a decision).

## Records that are behind (not edited in this update)

- [EXIT_EVIDENCE.md](EXIT_EVIDENCE.md) (14 Dec): says no P2/P3 review has run, G-W1 undecided, recurring submit refused, the final gate and WP-J/WP-3F e2e re-runs owed. The ledger supersedes all four.
- [RELEASE_RUNBOOK_P2_P3.md](RELEASE_RUNBOOK_P2_P3.md) "Owner inputs still needed": I1, I8, I9, the canary minimum and the observe window are answered in the ledger (14 Dec).
- [TENANT_BRANDING_HANDOFF.md](../TENANT_BRANDING_HANDOFF.md): its shared release blockers (Reports gate, `provider-secrets-at-rest`) were fixed (ledger 14 Dec).

## Rules for whoever continues

- Never write to git; the owner commits once. Read-only git is fine.
- Never edit a `LEDGER.md` unless you are the coordinator.
- Database tests: disposable PostgreSQL 16 only, every variable inline on one command line, target asserted first (P1_PLAN §9).
- New dependency: edit `package.json`, run `npm run lockfile:update`; the owner runs the move-aside install.
- No AWS, IAM, DNS or network action by engineering. No production change without the owner's approval for that step.
- Do not modify or restart the independent `apps/unnatividya` website. The pilot's DNS records go in its zone only through the owner, and never change the website's records.
- Never put credentials, keys or connection strings in docs, tests or logs.
- Keep the status vocabulary above. Never mark a whole requirement passed.
- At the end of each slice: update this file, the [P0 TRACEABILITY](../communications-phase-0/TRACEABILITY.md) rows in P2_PLAN §10 and the P0 [PROGRESS](../communications-phase-0/PROGRESS.md) log; give the coordinator the ledger text.

## Links

This folder is linked from the [P0 handoff](../communications-phase-0/AGENT_HANDOFF.md), [P0 PROGRESS](../communications-phase-0/PROGRESS.md), [P0 TRACEABILITY](../communications-phase-0/TRACEABILITY.md), [NEXT_AGENT_PROMPT.md](../communications-phase-0/NEXT_AGENT_PROMPT.md), the [P1 handoff](../communications-p1/HANDOFF.md) and the [P3 handoff](../communications-p3/HANDOFF.md).
