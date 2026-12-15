# Phase A, demo, telephony: agent handoff and current state

**Last updated:** 2026-12-12 (doc audit after cleanup-guide2). **Updated by:** the coordinating agent, after every task. If this file is older than the latest dated line in [work-log/LEDGER.md](work-log/LEDGER.md), trust the ledger.

This is the entry point for any agent continuing this work. It covers:
- the phase A stop-ship fixes;
- the contextual "create" prefill (P1–P14);
- the demo workspace (D1–D13);
- the final whole-branch review and its fix batches;
- the telephony rework (T1–T18).

It describes the **working tree**. All of this work is uncommitted, and the owner commits once at the very end.

A separate workstream, **Communications phase 0**, has its own handoff: [docs/communications-phase-0/AGENT_HANDOFF.md](../communications-phase-0/AGENT_HANDOFF.md). It owns migrations 0165–0167, plus API-key, SCIM, auth/password, module-switch, worker and `scripts/lib/*` changes. Its changes are part of the tree; never revert them. **Communications is now the priority stream** and is run by the same agent (NEXT_AGENT_PROMPT.md prompt A); this stream works only when Communications is blocked or waiting on the owner.

**2026-12-13 (Communications status pointer):** P1 and P2 are being built locally. They use migrations 0171–0179 (0174 unused), and 0183 is reserved. Nothing is committed: the owner commits only after Communications P0–P3 are built. See [P1 handoff](../communications-p1/HANDOFF.md), [P2 handoff](../communications-p2/HANDOFF.md) and [P3](../communications-p3/), and run `ls migrations | tail -5` before taking a migration number.

**2026-12-15 (Communications status pointer):** Communications P0–P3 are implemented locally and locally tested (migrations 0171–0205; 0174 and 0192 unused), reviewed once per phase with the fixes not re-reviewed, and the final CI-like gate passed locally with the CI job emulated. Nothing is committed or deployed. Before the single commit the owner runs the move-aside `npm ci` (lockfile pins `unzipper` 0.12.5). See [P0 handoff](../communications-phase-0/AGENT_HANDOFF.md), [PROGRESS P0-43](../communications-phase-0/PROGRESS.md) and the [P3 handoff](../communications-p3/HANDOFF.md) open items.

**2026-12-14 — approved UI/branding parallel slice:** tenant logos, branded login links and one tenant-owned CRM subdomain per tenant are implemented locally, plus Workspace profile reflow/date-contract cleanup. This owner-approved priority is separate from the active Communications stream. Read [TENANT_BRANDING_HANDOFF.md](../TENANT_BRANDING_HANDOFF.md) for exact files, 185 focused passing tests, 26/27 native PG16 checks, browser evidence and shared release blockers. Migration 0198 was applied only in a disposable fixture; no normal-dev/VPS/DNS/Git change. Custom-domain production activation remains pending. Preserve the other agent's analytics work. Latest type/build/migration retries pass; Reports/provider-secret test failures still need that owner's resolution.

---

## 1. Resume safely (do this first)

1. Read [AGENTS.md](../../AGENTS.md); Next.js 16.4 has breaking changes.
2. Then read this file, the **last ~80 lines** of [work-log/LEDGER.md](work-log/LEDGER.md), [work-log/CONSTRAINTS.md](work-log/CONSTRAINTS.md) and [work-log/PARALLEL-RULES.md](work-log/PARALLEL-RULES.md).
3. Check `git status` / `git diff --stat HEAD` **read-only**.
4. Owner's standing rules, which are binding:
   - **Never stage, commit, stash, reset, checkout, restore, `git mv` or `git rm`.** Give **no git commands** until the owner says everything is done. Use plain `mv`/`rm`.
   - Ask business decisions **one at a time**, using the AskUserQuestion tool, with a recommended option first.
   - Never ask for provider keys or passwords in chat.
   - Don't touch `apps/unnatividya`. Don't touch the owner's local "Unnati Vidya" VoiceProviderSettings row.
   - Never run plain `npm install` inside `crm/`, because it rewrites the outer workspace lockfile. Edit package.json, then run `npm run lockfile:update`.
   - There are **no live customer tenants yet**, so no legacy-data transitions or customer comms are needed.
5. The scratchpad used so far (`/private/tmp/claude-502/.../scratchpad/sdd-phase-a/`) has been losing files. The **durable copies are in [work-log/](work-log/)**. Set `WORK=/private/tmp/phase-a-work` (or any folder) and use:
   - `work-log/brief.sh <plan.md> <TaskId>`, which extracts one task's brief from a plan doc into `$WORK/briefs/`;
   - `work-log/snap.sh <name>`, which snapshots crm/ code folders for per-task diffs;
   - `work-log/pkg.sh <snapshot> <name>`, which writes a review diff package.

## 2. How the work is run

This is subagent-driven development, adapted to these rules (no git writes, no worktrees).

- **Plans** are in this folder:
  - a1-auth.md … a9-phone.md: the phase A sections;
  - d-demo-prefill.md: P1–P14 and D1–D13;
  - t-telephony.md: T1–T18.
  - The index is [../PHASE_A_STOP_SHIP_PLAN.md](../PHASE_A_STOP_SHIP_PLAN.md), which has the owner decisions in §5.
  - Each task has Why, Files, Interfaces, failing test, implementation, verify and manual check. "Amended after owner decision" / "Coordinator note" blocks override the text below them.
- **Per task:**
  1. Snapshot.
  2. Dispatch one implementer subagent with: the brief path, CONSTRAINTS.md, the section-context file (the header of the plan doc), the earlier reports for the interfaces, the parallel-work rules, and the report-file path.
  3. Review: the coordinator reviews small diffs inline; large or security-critical ones get an independent reviewer (opus).
  4. Fix round, which resumes the same implementer.
  5. Record `Task X: complete` in LEDGER.md.
  6. Every judgement call is written as `Ruling: <what> — <why> — <cost if wrong>`.
- **Parallelism** (the owner asked for maximum parallelism "without issues"):
  - Only tasks with **disjoint file lists** run in parallel.
  - **Only one migration task in flight** at a time.
  - Agents must not edit another agent's files, and re-run gates if a failure is only in someone else's files.
  - Keep to **3 concurrent heavy agents**. 4–5 opus agents tripped the 5-hour and weekly usage limits. When an agent is cut off, resume it with SendMessage; its work is saved.
- **Never run `scripts/demo-seed-smoke.ts` in parallel.** It uses a fixed workspace id, and parallel runs deadlock. The coordinator runs it alone.
- **Gate per task:**
  - `npx tsc --noEmit -p . --incremental false`;
  - eslint on the changed files;
  - the full `npx vitest run`;
  - `npm run lint:crm`;
  - the named smokes (`npx tsx scripts/<name>-smoke.ts`, local Postgres only).
  - Latest full suite: **365 files / 4,455 tests passing** (2026-12-13, after the telephony fix round and Communications P0-37; Node 24).
  - **Final-gate carries:** form-submit-side-effects-smoke has a stale admin fixture (`isPlatformAdmin` without a PlatformAdmin row); voice-bot-knowledge-smoke's unknown-site assertion never matches the guard's wording. See the ledger.
- **No browser** is available in this environment. UI tasks describe what they render, and the owner does the browser checks.

## 3. Status (2026-12-12)

### Done and reviewed
- **Phase A, all sections:**
  - A1: auth, 2FA, IP allowlist, secrets at rest and backfill.
  - A2: public forms.
  - A3: automation engine, webhooks wait/background, event backlog.
  - A4: messaging, nodemailer, unsubscribe, provider webhook tokens, campaign per-recipient, quiet hours, AI caps, suspension.
  - A5: exports access, partial updates, dead settings removed, module availability, rule-only scoring.
  - A6: admin-only settings, `safeOutboundFetch` with DNS pinning, telephony secrets.
  - A7: activity history: sources, feed and history APIs, the new Activity/History tabs.
  - A8: truthful forms: shared rules, duplicates, statuses, pattern safety.
  - A9: phone standard, E.164 plus parts.
  - Migrations 0148–0164 are applied locally.
- **P1–P14:** contextual prefill everywhere (header Create menu, pickers, case, application, call outcome).
- **D1–D13:** the demo workspace, with `npm run demo:seed` / `demo:reset`. The local demo exists. Logins (local password `Unnati-Demo#2026`; production requires `DEMO_PASSWORD`) are on `@unnati-demo.example`: admin@, head@, sneha@, priya@, arjun@, partner@.
- **Extra fixes:** case lead visibility, Cases list for non-admins, SLA pause/resume, gamification redemption.
- **Final whole-branch review:**
  - 4 independent reviewers, with reports in [work-log/final-review/](work-log/final-review/).
  - They found 0 Critical, 16 Important and 43 Minor.
  - **All Important findings are fixed** in fix batches A, B, C and D ([work-log/reports/FIX-*.md](work-log/reports/)).
  - The Minors that were not fixed are listed as "parked" in those reports and the ledger.
- **Telephony** (plan [t-telephony.md](t-telephony.md); research [work-log/telephony-findings.md](work-log/telephony-findings.md), [work-log/mcube-research.md](work-log/mcube-research.md)):
  - **T1–T7 done:** config model and migration 0164; code moved out of crm.ts; settings validation; secret call-update URL; merge tokens and request builder; custom click-to-call with log-first and provider call id; the call-update pipeline with mapping, correlation and lead matching.

- **T8 + T9 done (2026-12-12):** inbound popup recipients (mapped agent → team of the dialled number → lead owner → queue team → admins) and the popup options; team caller ID and team inbound numbers (Plivo rings the team, up to 10 phones). Full suite 345 files / 4,128 tests.

- **T16 done (2026-12-12):** sample payloads and curl for webhook subscriptions and the automation webhook step; E164 default for new and updated subscriptions. It created a minimal `src/components/common/sample-payload.tsx`, which **T13 should reuse and extend**, not duplicate.

- **T17 done (2026-12-12):** docs/TELEPHONY_CUSTOM_CONNECTOR.md, the Plivo and phone-standard doc updates, and the exotel/twilio keywords removed. **Carry:** fill the guide's §7 after T10, §8 after T11 and §10 after T15, reconcile the screen labels after T12–T15, and check the hand-written §6 samples against T13's.

- **T11 done (2026-12-12):** agent panel: a frame route that loads only the saved panel URL for the user's workspace; CSP, the Caddyfile exclusion and the dock. **Caddy must be redeployed** before it works in production. **Carry:** fill the guide's §8.
- **T10 done (2026-12-12):** outcome push to the provider through the webhook outbox, with migration **0168** applied. **Carry:** fill the guide's §7.

- **T12 done:** the settings shell with provider picker, six tab files (tab-props.ts contract), Numbers & agents with a mapping table, and Compliance & queues.
- **T13 + T15 server parts done:** the samples generator and route; the preview, test-call (confirm, admin, rate-limited, audited) and read-only simulate routes.
- **FIX-open-bugs done:**
  - app-key writes no longer fail on the audit FK (they act as the install owner, with source APP);
  - distribution lock order fixed;
  - history hides the names of linked records you can't open;
  - dead lead-quick-view.tsx deleted.
- **T18 done:** `scripts/telephony-custom-connector-smoke.ts`, 26 real-DB checks (click-to-call, call-update matching, status mapping, popup routing, wrong token, activity source). No product bugs found.
- **T14 done:** the Agent panel & popup tab (https-only addresses, size checks) and the Teams tab (each team its own numbers).
- **T13 screen done:** the Call updates tab (secret URL, signing secret, field and status maps, samples) and the custom request editor (headers masked once saved).
- **T15 screen done:** the Test tab: preview of unsaved settings, a confirmed real test call (saved settings only) and a read-only call-update checker.
- **FIX-worker-pdf done:** report and invoice PDFs load `@react-pdf/renderer` through a lazy native `import()`, so worker PDF exports work under tsx; the demo seed's hyphenate shim is removed (demo-seed-smoke 55/55).

- **Clean-up + T17 carries part 2 done** (report: work-log/reports/cleanup-guide2-report.md): dead testCall code removed; Recent Call Logs shows "Outcome sent / not sent / Sending outcome" and "Unmapped status"; validateTelephonyDraft blocks Save on panel/popup/team problems; guide §5 curl, §10 Test tab and all screen labels reconciled (no TODO/Coming left). Bug fixed: the default outcome body used a non-existent `{{disposition}}` token. Suite 357 files / 4,289 tests; plivo-smoke 17.

### In progress
- Nothing running (2026-12-12 doc audit). If a report is missing for a task, check `git diff` on its files before continuing.

### To do, in order
1. ~~A **final telephony review** (independent, opus), then one fix round.~~ **Review done (2026-12-13):** [telephony-review.md](work-log/final-review/telephony-review.md): 0 Critical, 3 Important, 16 Minor. **Fix round:** TR-I1–I3, M8 and M9 fixed by the coordinator; M3, M5, M6, M10, M11 and M12 fixed by an implementer agent; M1 and M13 also fixed by the coordinator. Parked as documented: M2, M4, M7, M14, M16, plus M15 guide wording beyond what the fixes touched. **The review and fix round are complete.** Original item: Give the reviewer the open concerns from cleanup-guide2-report.md:
   - test-call result shows header values typed directly as headers in clear (only the API key is masked) — small server fix;
   - Agent panel switch on with an empty URL is not blocked on Save (switch is local state; add `agentPanelEnabled` to the draft);
   - hidden team rows are validated while "Give teams their own numbers" is off (only the save-bar shows it);
   - benign import cycle telephony-draft.ts ↔ panel-teams-helpers.ts;
   - copy: "Recent calls" vs "Recent Call Logs" in custom-request-editor.tsx;
   - from T13-UI: admin settings GET returns header values and the signing secret in clear (weigh write-only headers).
2. ~~A **final full gate on a quiet machine**~~ **Done 2026-12-13 (passed):** full vitest 365/4,455, tsc, lint, all 88 `.ts` smokes (one at a time, demo-seed last, disposable DB) and `npm run build`. See the ledger for the fixture notes. **Smokes expect dev-DB fixtures:** the seed admin `admintest@test.com`, an active PlatformAdmin and a lead in the seed tenant. On a fresh disposable DB, seed those first. Browser `ui-*.cjs` smokes not run (no browser). Original item: tsc, lint, the full vitest run, every `scripts/*-smoke.ts` run one at a time with demo-seed last, and `npm run build`.
3. ~~An **owner summary**~~ **Done 2026-12-13:** [OWNER_SUMMARY.md](OWNER_SUMMARY.md) (deploy checklist, browser checks, known limits). **Committed as `c606f5e` and deployed to the VPS by the owner on 2026-12-13 (reported fine).** Still owed: the owner's browser checks, platform admins' 2FA enrolment, and the CI result for `c606f5e`.
4. **T19 inbound routing lookup (sticky agent): done locally 2026-12-13, uncommitted.** `GET/POST /api/integrations/telephony/routing/u/<settingId>/<token>?caller=<number>` answers the caller's lead owner (owner decision: owner only, no availability check, no fallback; no lead = `found:false`). Shown in Call updates as "Inbound routing lookup URL". Guide: [TELEPHONY_CUSTOM_CONNECTOR.md](../TELEPHONY_CUSTOM_CONNECTOR.md) §5. The MCube integration document (Claude Docs) describes it for MCube. Browser check owed: the new block in the Call updates tab.

## 4. Owner decisions (binding; quick reference)
- **Phase A §5 decisions:** see PHASE_A_STOP_SHIP_PLAN.md. Selected ones:
  - Forms and automations are managed by admins only.
  - Journeys can be published by admins or Marketing = Full.
  - Calling quiet hours are on, 21:00–09:00 in the workspace TZ.
  - The IP allowlist is built in phase A, with a per-workspace partner switch.
  - Form redirects allow any https URL.
  - The form limit is 10/hour per IP and 2,000/hour per form.
  - DNS pinning is in phase A.
  - Automation webhook failure stops the run and keeps earlier steps.
- **Phone (A9):**
  - Store E.164, plus `phoneCountryCode`/`phoneNational`, which appear in exports only.
  - Merge tokens in all formats for integrations, connectors and telephony.
  - Reject invalid import phones.
- **Activity history:**
  - Applies to both lead and opportunity.
  - Compact summary with the user name; click to expand formatted fields.
  - Show old → new, with who and when on everything, including system sources.
  - No repeated fields; read-only; keep "Deleted" entries.
- **Demo:**
  - Opportunities are "University N – …".
  - Medium-size data with role logins and one fixed password.
  - Production refuses to run without `DEMO_PASSWORD`.
  - Random valid Indian mobile numbers.
- **Scoring:** model scoring stays off (`MODEL_SCORING_ENABLED`). **Lead scores are rules only**; the "Change lead score" automation step is removed.
- **Telephony:**
  - Skip MCube for now; make the custom connector flexible enough for it.
  - Make **all** dead settings work: disposition push, agent panel, team assignment, popup options, status mapping.
  - Call updates: a per-workspace secret URL accepting JSON, form or GET, with field mapping. Signed JSON keeps working.
  - An unmatched inbound popup goes to the lead owner, else the queue team, else admins.
  - Settings layout: provider first, then tabs.
  - Teams have their own caller ID and incoming number.
  - Planner choices accepted: a Plivo team number rings the whole team (up to 10 phones); a new call-update URL stops the old one immediately.
- **Coordination:** Communications changes are part of the tree; Communications is now the priority stream (prompt A).

## 5. Deploy checklist (collected; keep adding)
- **Production `.env`:**
  - `MARKETPLACE_SECRET_ENCRYPTION_KEY`; the app throws if it's missing. On an existing install, if it's missing, set it to the current `JWT_SECRET` value, never a new random one (secret-encryption.ts O1 note).
  - `COMMUNICATIONS_WEBHOOK_SECRET` is retired (per-connector webhook tokens since A4-6); remove it or leave it, it's unused. `MODEL_SCORING_ENABLED=false` (the default when unset).
  - `APP_URL` as the public https URL, which List-Unsubscribe needs.
  - `DEMO_PASSWORD`, only if you seed the demo there.
- **Caddy:** pin the Caddy image version, and redeploy Caddy after T11 (for the agent panel frame). Run the plan's curl IP check before any customer enables the allowlist.
- **Before the next deploy (with the B1 backup service):** run `docker compose version` on the VPS; it must be **2.24 or later**. The compose file now uses `env_file: {path, required: false}`, which older Compose can't parse, and that would break every compose command.
- **During the migration deploy, stop web and worker.**
- **After deploy, run once:** `npx tsx scripts/encrypt-secrets-at-rest.ts` (dry run first), then `npx tsx scripts/recompute-rule-scores.ts`. (Since G5, 13 Dec 2026: this alias of `scripts/secrets-rewrap.ts` is a dry run unless `--apply` is given; after the G5 release use `secrets-rewrap.ts` per docs/runbooks/SECRET_KEYS.md.)
- **Platform admins** must enrol two-factor. Locally only, `ALLOW_PLATFORM_ADMIN_WITHOUT_MFA=true` waives it.
- **Locally:** run `npm ci` with the owner's move-aside routine, so `undici` 7.30.2 and nodemailer 10.6.x match the lockfile.

## 6b. Go-live minimum (answered to the owner on 2026-12-12)

> **Owner decision (2026-12-12, Group 2):** before customer go-live, the CRM web/worker database login (`crm_app`, superuser/BYPASSRLS on the VPS today) moves to a restricted login in **its own hardening release**, after off-server backups and a tested restore exist (phase B / Communications group 6). Add it to the go-live checklist. Design: docs/communications-phase-0/G2_SERVICE_PRINCIPAL_DESIGN.md.
>
> **Owner decision (2026-12-12, later):** Communications follows the spec order (all P0 groups, then P1…), and **go-live waits for the new Communications module**; the customer is not handed the CRM on the existing SMTP/connector messaging alone. The list below still applies, plus Communications spec phases **P0–P3** (the owner's launch line: SES system and business email, full email campaigns; official WhatsApp P4–P5 after launch). See docs/communications-phase-0/AGENT_HANDOFF.md §1.

The owner decided to launch after phases A–C, and phase B is needed before any customer data is trusted to the platform. The shortest honest path for the first 2–3 customers:

1. **Finish or contain the half-built work.**
   - Telephony T1–T18 is built (server, settings screen and real-DB smoke). Still needed before customers use it: the final telephony review and its fixes, plus the owner's browser check of the phone settings screen.
   - Final full gate.
   - The owner's browser click-through.
   - The owner commits, then deploys with web and worker stopped for the migrations.
2. **Deploy steps:** see §5. (The worker PDF export problem is fixed.)
3. **Phase B essentials:**
   - off-server encrypted backups with a tested restore;
   - alerting and uptime;
   - Postgres tuning and resource limits;
   - terms, privacy policy and DPA;
   - the DPDP notice and consent on forms, plus erasure;
   - call-recording disclosure.
4. **Phase C minimums**, to be decided with the owner one at a time:
   - an invitation and welcome email (or hand-made workspaces meanwhile);
   - per-workspace plan limits (or manual watching);
   - white-label: at launch or right after;
   - the email provider and verified sender domain. This overlaps Communications P0, which is not release-ready yet.
5. **Not needed for go-live:**
   - phases D–G;
   - Razorpay billing;
   - the ML fix;
   - the voice bot;
   - the parked Minors.

**Offered:** a "Go-live plan" document with a checklist, order and the decisions asked one at a time. Not yet requested.

## 6. Known open items (not stop-ship)
- **Build memory:** resolved. On a quiet machine the build passes with the default heap (2026-12-13); use `NODE_OPTIONS=--max-old-space-size=8192` only if a loaded build server runs out of memory.
- **Parked Minors** from the final review: see the FIX-A..D reports. Examples:
  - lock-order deadlock risk (M2);
  - linked-record names shown in history;
  - background jobs rebuilding the user without the MFA gate;
  - lead-quick-view.tsx is dead code.
- **Browser checks** are still owed, by the owner: contextual Create forms, the call chip, the IP allowlist page, 2FA enrol, the Activity and History tabs, and the new phone settings once built.

## 6a. After phase A: phases B–G (instructions)

None of these phases has started. The scope comes from [../PRODUCT_READINESS_AUDIT.md](../PRODUCT_READINESS_AUDIT.md), with the phase table in §8. The finding IDs (BE-, OPS-, LEGAL-, ADM-, SAAS-, MH-, FE-, UX-, ML-, VB-) are detailed in [../product-readiness-audit/](../product-readiness-audit/) 01–08.

### How to run each phase, the same way phase A was run
1. **Plan first, no code.**
   - Write `docs/PHASE_<X>_PLAN.md`, an index with order, deploys, migrations and decisions, plus one section file per area under `docs/phase-<x>/`.
   - Use phase A's task format: Why, Files (real current paths), Interfaces, failing test, implementation, verify, and manual check.
   - **Re-verify every audit finding against the current code first.** Phase A, the P-block and the Communications P0 work already fixed some of them; mark those "done in phase A" with the evidence.
2. **Decisions:** list them in the plan and ask the owner **one at a time**, recommended option first. Record each answer in the plan's decisions section.
3. **Approval:** the owner approves the plan ("Approve, don't start yet" or "start phase X") before any code changes.
4. **Execute** with the method in §2:
   - one implementer per task, then review and fix rounds;
   - rulings in a ledger;
   - parallel only on disjoint files, at most 3 agents, one migration at a time.
   Keep a ledger and handoff for the phase, or extend this one.
5. **Close:** a final whole-branch review by independent reviewers per area, fix batches, then the full gate.
6. **Communications overlap:** check [../communications-phase-0/AGENT_HANDOFF.md](../communications-phase-0/AGENT_HANDOFF.md) for anything that stream already covers or owns. Examples:
   - its email provider and sender ownership (migration 0165) overlap MH-2, SAAS-6 and white-label system emails;
   - its platform-alert outbox overlaps OPS alerting;
   - API keys and SCIM are Communications-owned.
   Don't build parallel systems; reuse theirs.

### Phase B: operate safely (~2 weeks plus legal text). Recommended next.

**Plan drafted 2026-12-13 (docs only, not approved):** [../PHASE_B_PLAN.md](../PHASE_B_PLAN.md), sections in [../phase-b/](../phase-b/) and its own [HANDOFF](../phase-b/HANDOFF.md)/[LEDGER](../phase-b/LEDGER.md). It has 29 ordered tasks (about 16.5 developer-days plus legal drafting, owner/operator setup and 7 nights of backup evidence) and 11 owner decisions, D1–D11, asked one at a time. No code until the owner approves.
**Scope:**
- encrypted nightly backups of the database and uploaded files to an **S3-compatible bucket in an Indian region**, with 30-day retention and a weekly automatic restore test (decided);
- a rebuild runbook;
- alerting and uptime;
- Postgres tuning and resource limits for the 16 GB VPS (OPS-7);
- a safe migration deploy (stop web and worker, run migrations, start);
- legal documents (terms, privacy, DPA);
- the DPDP notice and consent on forms;
- call-recording disclosure;
- erasure fixes;
- the website tracker fix.

**Decisions to ask:**
- ~~the bucket provider and region~~ **decided 2026-12-12: AWS S3, Mumbai (ap-south-1)**, the same AWS account as Communications' SES; separate buckets/keys for backups vs app files;
- the alerting channel (email, WhatsApp or Slack);
- who writes the legal text (the owner's lawyer, or templates);
- the consent wording and where it appears.

### Phase C: sell to the first segment (aggregators, ed-tech, study-abroad; ~10–12 weeks, 2–3 developers)
**Scope:**
- the must-haves MH-1, MH-2, MH-3, MH-6, MH-8 and MH-10. MH-8 is the provider connectors; the telephony rework in this stream is a start. MCube was explicitly skipped for now.
- Sales-led provisioning: an invitation email instead of an admin-typed password, a welcome email, an education starter template and region settings (PA-4, ADM-2, SAAS-6). Unbuilt modules off by default is already done in A5-9.
- Admin safety (ADM-3 to ADM-5).
- **Per-workspace plan limits** set by the platform admin (users, messages, AI and voice spend), with manual invoicing (decided).
- **Full white-label** (decided): subdomain or custom domain with automatic TLS, a branded login, logo and colours everywhere, branded system emails from a verified sender domain, and no Unnatify mention.
- The scale items BE-6, BE-7, BE-8 and BE-14 (they can hurt even one larger customer).

**Decisions to ask, when white-label starts:**
- the platform base domain;
- Caddy on-demand TLS for custom domains;
- cross-domain sessions.

### Phase D: everyday usability (~3–4 weeks, alongside C)
The audit §4.5 usability list, including the counsellor top 15 and the older wave-4 list, plus the **student lead model** (guardian, course of interest).

**Owe from this work:** the browser checks of the phase A screens (§6).

### Phase E: admissions suite (~8–12 weeks, after launch, to open colleges)
MH-4, MH-5, MH-7, MH-12 and MH-14: the applicant portal, fees, application lifecycle and offer letters.

### Phase F: scale and foundations (ongoing)
**Scope:**
- the §4.1 scale items as the customer count grows (start the rest at about 10 customers);
- the shared data cache, types, lint ratchet, route wrapper and validation, done as areas are touched;
- **database row-level security only after a full staging test**. Phase A found queries that rely on `crm_app` bypassing RLS (MfaBackupCode).
- Known parked Minors from the phase A final review, such as the lock-order deadlock risk (M2).

### Phase G: general SMB and delighters
MH-13, MH-15, MH-19 and MH-21, then §7.3, after the education launch.

### After launch
- Razorpay subscription billing (decided: manual invoicing first).
- **The ML fix (ML-1 to ML-5), then switching model scoring back on** with `MODEL_SCORING_ENABLED`. Lead scores are rules-only until then; the "Change lead score" step was removed.
- **The voice bot**: it is off for every workspace and was never offered at launch. Then VB-2 (compliance) and VB-3 (capacity). The open production items are in audit §10 Q8.
- The remaining scale work as you approach about 10 customers.

## 7. Prompt to give a new agent

Copy this as the first message to a fresh agent:

> You are continuing a long-running engineering effort on a multi-tenant CRM in `/Users/arjunh/Documents/crm/crm`. Start by reading `docs/phase-a/HANDOFF.md`, which is the authoritative state, then the last ~80 lines of `docs/phase-a/work-log/LEDGER.md`, `docs/phase-a/work-log/CONSTRAINTS.md` and `docs/phase-a/work-log/PARALLEL-RULES.md`. Follow the owner's standing rules in HANDOFF §1 exactly: never write to git, ask decisions one at a time, never run a plain `npm install`, and don't touch apps/unnatividya.
>
> Resume at the first item under "In progress" / "To do" in HANDOFF §3. Use subagent-driven development as in §2:
> 1. Extract each task's brief with `docs/phase-a/work-log/brief.sh`, and snapshot with `snap.sh`.
> 2. Dispatch one implementer per task, with the brief, CONSTRAINTS, the plan's header as section context, and the prior task reports.
> 3. Review the result: inline for small diffs, or with an independent reviewer for large or security-sensitive ones.
> 4. Run a fix round if needed.
> 5. Record `Task X: complete` plus any `Ruling:` lines in the ledger.
>
> Run tasks in parallel only when their file lists are disjoint. Keep to 3 concurrent agents, with one migration in flight at a time, and never run demo-seed-smoke in parallel.
>
> After every task, update HANDOFF.md §3 and append to work-log/LEDGER.md. Telephony T18 is done: run the final telephony review, then the full final gate (§3 To do items 2–4), then give the owner a plain-language summary with the deploy checklist. Do not give git commands until the owner says everything is done.

## 8. Change log of this handoff
- 2026-12-12 (doc audit): cleanup-guide2 / T17 part 2 recorded as done; its concerns moved into To do 1 for the telephony review; suite count refreshed; Communications marked as the priority stream. Local dev DB verified with `npm run db:check-migrations`: all 169 migrations (incl. 0165–0168) applied.
- 2026-12-12 19:00–22:15: T10–T18, T12–T15 screens, FIX-open-bugs and FIX-worker-pdf done (see ledger).
- 2026-12-12 21:30: FIX-worker-pdf and FIX-open-bugs done; their §6 open items removed. Build-heap note added to the final gate. T13 screen, T14 and T15 screen running.
- 2026-12-12: created. T1–T7 done; T8, T9 and T16 running; T10's migration renumbered to 0168.
- 2026-12-12: added §6a (instructions for phases B–G) and prompt C in NEXT_AGENT_PROMPT.md. T10, T11 and T17 are running.
- 2026-12-12: T16 done. All agents are idle, so this is a safe hand-over point. Next telephony task: T10.
- 2026-12-12: T8 and T9 done. The owner is handing both streams to a new agent with **Communications as the priority**; this stream is secondary. Before creating a migration, check `ls migrations | tail -3`, because Communications may take 0168 first; then renumber T10 and note it here.
