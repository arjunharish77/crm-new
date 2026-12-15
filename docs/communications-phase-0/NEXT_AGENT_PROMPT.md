# Communications: prompt for the next agent

**Snapshot:** 15 December 2026, [PROGRESS P0-43](PROGRESS.md). Written before the owner's single commit, for whoever continues **after** it.

- **P0:** engineering is done locally (last P0 implementation: P0-41 / G5 and the group 2 restricted-login release). **P0 exit is incomplete** and waits on owner/operator steps.
- **P1** ([handoff](../communications-p1/HANDOFF.md), [ledger](../communications-p1/LEDGER.md)), **P2** ([handoff](../communications-p2/HANDOFF.md), [ledger](../communications-p2/LEDGER.md)) and **P3** ([handoff](../communications-p3/HANDOFF.md), [ledger](../communications-p3/LEDGER.md)) are **implemented locally and locally tested** (migrations 0171–0205, 33 files; 0174 and 0192 unused; fixture/disposable-DB applied only).
- **Reviews:** P1's CRM side had one independent review; P2/P3 had one shared review. All findings were fixed locally. **The fixes were not re-reviewed.** Never reviewed: `apps/communications/**` beyond consistency points, WP-12A, the P1 console, the simulator script, the WP-3O pages, the WP-3P load fixes and the final-gate fixes.
- **Final CI-like gate:** first run failed (R1–R3 and CI gaps C1–C5); fixed; **re-run passed locally with the CI `database` job emulated** ([report](../communications-p2/reports/FINAL-GATE-REPORT.md), [fixes](../communications-p2/reports/FINAL-GATE-FIXES-REPORT.md)). Not run: real GitHub Actions, gitleaks v8.24.3, Docker builds, Trivy, AWS, real DNS or SES, browsers.
- **Nothing is committed, deployed or integration tested** at the time of writing. The owner was to run the move-aside `npm ci` (lockfile pins `unzipper` 0.12.5), commit P0–P3 plus the tenant-branding slice once, push, and watch the first real CI run.
- **Owner decisions:** spec order; go-live waits for Communications P0–P3 (P0-28); combined release, roll forward only (14 Dec); every P1/P2/P3 decision is in the ledgers. Do not re-ask.
- **Next:** confirm the commit and the first CI result, then the P0 exit items, then [RELEASE_RUNBOOK.md](../communications-p1/RELEASE_RUNBOOK.md) (amended for the combined release) and [RELEASE_RUNBOOK_P2_P3.md](../communications-p2/RELEASE_RUNBOOK_P2_P3.md), each step with its own owner approval. Engineering work in the meantime: the follow-ups listed in the P3 handoff.

Copy the entire fenced prompt into the receiving agent's session when you want it to continue. For a status-only review, request that explicitly instead. The linked [detailed handoff](AGENT_HANDOFF.md) is the living current-state record. This prompt does not replace the specification and does not authorize production changes. If the repository or records have moved on, use the latest verified snapshot and update this prompt after the slice.

```text
Continue the Unnatify Communications work after the owner's single P0-P3
commit. First confirm what actually happened (commit, push, first CI run);
then take the next bounded, authorized task and keep the records current.
No git writes, no deploys and no production, AWS, IAM or DNS changes unless
the owner approves that exact step.

Repository and authority
- Workspace: /Users/arjunh/Documents/crm. The actual Git repository is
  /Users/arjunh/Documents/crm/crm. Verify the location before using commands.
- Read these first: AGENTS.md; docs/communications-phase-0/AGENT_HANDOFF.md
  (top snapshot) and PROGRESS.md P0-43 onwards; then the phase records:
  docs/communications-p1/HANDOFF.md + LEDGER.md + RELEASE_RUNBOOK.md
  (2026-12-14 amendment before Phase B); docs/communications-p2/HANDOFF.md +
  LEDGER.md (the two 2026-12-15 gate entries) + RELEASE_RUNBOOK_P2_P3.md +
  EXIT_EVIDENCE.md (14 Dec, partly stale); docs/communications-p3/HANDOFF.md
  + LEDGER.md. The LEDGER.md files are the source of truth. Only the
  coordinator appends to them; never edit a LEDGER.md as a sub-agent.
- Read docs/Unnatify_Communications_Engineering_Spec.md completely. All 23
  decisions D01-D23 and acceptance scenarios T01-T30 remain mandatory.
- Also binding: G2_SERVICE_PRINCIPAL_DESIGN.md (section 4.1 amended for M-3),
  G5_CREDENTIAL_CONTRACT.md, TRACEABILITY.md, SYSTEM_CALLER_PERMISSION_MATRIX.md,
  docs/TENANT_BRANDING_HANDOFF.md (same release) and the reports in
  docs/communications-p1/reports/, -p2/reports/ and -p3/reports/.
- Preserve the working tree, including unrelated edits. Do not reset,
  restore, stage, commit or push. Do not edit the approved spec to make an
  implementation look compliant.

Verify first, do not assume
- `git log -1`, `git status` (read-only): was the P0-P3 commit made, and is
  the tree clean apart from expected files? Was it pushed? What did the first
  GitHub Actions run show (the new postgres-iso service and own-step smokes,
  the test-only keyring, MODEL_SCORING_ENABLED, the 8 GB build heap,
  gitleaks v8.24.3 with the .gitleaks.toml allowlist, Docker image builds,
  Trivy)? Ask the owner for the CI result if you cannot read it. Record the
  answer in the ledgers via the coordinator.
- Did the owner run the move-aside npm ci (unzipper 0.12.5 installed)?
- Status vocabulary: planned -> implemented locally -> locally tested ->
  reviewed -> committed -> deployed -> integration tested -> production
  accepted. Before the commit, P1-P3 were implemented locally and locally
  tested, reviewed once per phase (fixes not re-reviewed), nothing deployed.
- AWS (account 433464105528, ap-south-1, profile unnatify-production; the
  laptop default profile is a different account) is the verified P1 baseline
  and closed for provisioning. SES production access is already granted, so
  the application's send-mode guard (default off) and the simulator/staff
  allowlist are the only barrier: no non-simulator send before P1 acceptance.
- Migrations 0171-0205 in the tree (next free number 0206). Run
  `ls migrations | tail -5` before taking a number.
- The shell's default Node may be 23; use a Node 24 binary for checks.
- P0-31 incident: a zsh env string was not word-split and a migration run
  reached the normal dev DB. Always pass env vars explicitly and assert the
  target before running anything against a database.

Open items (full list in docs/communications-p3/HANDOFF.md "Open items")
- P0 exit: (1) owner commit + green CI; (2) deploy + G5 release steps 1-5;
  (3) busy-hours capacity snapshot; (4) restricted-login release B2-6 (the
  tenant runtime gets no comm grant, G-W1); (5) B07 notification window;
  (6) final evidence review. Open risk: uploaded files are not scanned.
- Owner preparation list (P1 handoff open item 5): support mailbox
  support@unnatify.com, comm_service password entry, alert subscription,
  AWS CLI on the VPS, group 4 numbers, backup + restore test, written release
  approval, key-rotation reminder (3 Mar 2027), SignatureVersion 2 switch at
  the dark deploy, written canary approval before P1 Phase J; for the pilot,
  I6 values and the workspace postal address.
- AWS approvals, each asked separately when its phase is next: A1, A2 (with
  ses:PutEmailIdentityDkimAttributes for the DKIM restart, and the WP-F
  amendment), A3, P3-AWS3.
- Phase F prerequisites (before ENFORCE_TENANT_RLS=true in production): F2
  stored normalised email column; processDueAutomationJobs tenant context;
  tenant comm policies never needed (G-W1).
- Follow-ups: tenant-side UNKNOWN resolution action; splitting mixed-rule
  bulk sends; Super Admin stalled-runs list; held-run owner reassignment;
  tenant reputation panel; F8, F10, F12; message reference in the unsubscribe
  token for unsubscribe triggers; form builder / marketplace flag mapping;
  API-keys contactFlags switch.
- Manual browser and mail-client checks (WP-3O checklist, WP-3C builder,
  Outlook/Gmail/Apple Mail dark mode, preference page, P1 console).
- COMM_CLICK_TRACKING stays off until the mail-client/scanner check passes.
  Reputation enforcement (COMM_REPUTATION_ENFORCE) stays observe until the
  owner switches it. I3 prices: none seeded, billable sends blocked until the
  owner creates the first price version.

Next task (pick the first that applies, confirm with the owner when unsure)
1. If the commit or CI is not done or not green: help the owner get CI green
   with the smallest local fix, re-running the failing step locally on a
   disposable cluster; never weaken a check to pass it.
2. If CI is green: support the P0 exit items and the release runbooks as an
   output reviewer. The owner/operator runs every AWS, VPS, DNS and database
   step; you review pasted output and give the coordinator ledger text.
3. Otherwise, the follow-ups above, one bounded slice at a time, each with
   a report. An independent re-review of the post-review fixes, the
   final-gate fixes, WP-3O and apps/communications is recommended before
   activation; ask the owner whether to run it.

Authorization and boundaries
- Do not repeat answered questions; the ledgers list every decision. A01-A04,
  G2 1-3, G5 Q1-Q5 and B21 answers stand.
- No production access or mutation, deployment, role demotion, global RLS
  switch, environment change, AWS/IAM/DNS action, provider resource creation
  or live sending without the owner's approval for that exact step. No
  normal-development database mutation from tests.
- New dependency: edit package.json, run `npm run lockfile:update`; the owner
  runs the move-aside install. Never run npm install/ci in crm/crm.
- Never modify or restart the independent apps/unnatividya website or shared
  services. The pilot domain unnatividya.com shares the website's DNS zone:
  the owner adds only the DKIM CNAMEs and bounce.<domain> records and never
  changes the website's records.
- No communications service receives CRM owner credentials, API-key secrets
  or broad table access; comm_service sees only schema comm. Do not grant
  around a failing test. A new SECURITY DEFINER or grant is a G2 change and
  needs the owner.

Verification and delivery
- Verify Node 24/npm 11. Run focused tests, then type, lint, env and broader
  regression checks. Database checks use a DISPOSABLE loopback PostgreSQL 16
  cluster only, with every variable inline on one command line and the target
  asserted first; remove it afterwards and record that.
- No browser, Docker, live provider, load or real recovery certification
  follows from unit/native tests. Report unrun and failed checks plainly.
- After a meaningful slice: write a report in the phase's reports/ folder;
  give the coordinator the ledger entry text; update the phase HANDOFF,
  AGENT_HANDOFF.md, a dated PROGRESS.md summary (next number P0-44 unless
  taken), the affected TRACEABILITY.md rows (never a whole requirement
  passed) and this prompt.
- Report the result, relevant paths, verification and limits, and the next
  concrete task.
```

For command details, see [handoff section 7](AGENT_HANDOFF.md#7-verification-recorded-and-how-to-reproduce). The P0 exit groups are in [handoff section 8](AGENT_HANDOFF.md#8-p0-exit-and-later-phase-dependencies). Phase records: [P1](../communications-p1/HANDOFF.md), [P2](../communications-p2/HANDOFF.md) and [P3](../communications-p3/HANDOFF.md). Maintaining these records is part of each Communications slice; no background updater is running or requested.
