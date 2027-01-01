# Platform admin

Tenants (workspaces), module entitlements and plans, Super Admin screens, feature gates, module health, emergency suspension, platform audit, demo workspace, usage limits.

## What it is

Platform admins (separate `PlatformAdmin` membership, MFA required) run all workspaces from `/platform-admin`: create tenants, set modules (Enabled / Trial with end date / Suspended / Disabled) and usage limits, impersonate (audited), suspend/reactivate workspaces, see module health, the platform audit trail and the Communications controls (emergency stop, platform email console, email credits and prices, email routing, reputation, email health, domain list).

## How it works

- **Module catalogue** is created by migrations (0037, 0118 lifecycle, 0120 health, 0122 emergency suspension, 0126 feature flags folded into modules, 0161 phase A defaults, 0179 Communications keys). Core modules always on (Dashboard, Leads, Lists, Activities, Tasks, Views, Security & Admin). A missing setting counts as enabled, **except** Communications keys and VOICE_BOT (missing row = off). Not-built keys (COUNSELING, QUALITY_MANAGEMENT, DEVOPS_OPS) can't be enabled. Dependencies enforced (e.g. Payouts needs Partners; Journey Orchestration needs Automations and Marketing; VOICE_BOT needs Telephony; Communications bulk needs email). Module entitlement is authoritative over old feature flags.
- **Impact preview** before disabling/suspending (automations, scheduled campaigns/journeys, report schedules, assignment rules, forms, webhooks paused; data kept). Health badges per module ("Recheck health"; Platform Admin › Module Health). Tenant admins see Settings › Modules and can request access.
- **Create tenant:** bundles Starter / Admissions / Full or one by one; usage limits (users, partner logins, storage, messages; empty = unlimited); first admin user (forced password change; invitation email available since P1); optional demo data. Communications modules default off in the create dialog.
- **Emergency suspension** without the UI: `scripts/module-emergency.ts` in a one-off worker container (`suspend` / `lift` with `--module`, `--all-tenants` or tenants, `--actor <active platform admin email>`, `--reason`, `--dry-run` first); new tenants don't inherit a suspension (re-run `suspend`). Communications has its own **emergency stop** (Platform admin › Communications › Controls; typed confirmation + reason; tenant enqueues recorded SUPPRESSED; platform auth mail unaffected).
- **Platform audit** `PlatformAuditLog` (0169): append-only, trigger-enforced, platform-only reader `GET /api/platform-admin/audit`.
- **Tenant suspension:** queued messages held; messages held over 7 days are cancelled at reactivation; suspension over 7 days keeps campaigns paused and cancels overdue steps/webhooks (`Tenant.suspendedAt`, 0160).
- **Demo workspace** (`npm run demo:seed` / `demo:reset`, `scripts/demo-workspace.ts`): separate "Demo" workspace (about 300 leads, 120 opportunities "University 1".."University 8", 600 activities/calls/tasks over 90 days, cases, applications, campaigns, forms, partners, payouts, gamification, reports); logins admin@, head@, sneha@, priya@, arjun@, partner@ on `@unnati-demo.example`; production refuses without `DEMO_PASSWORD`; never touches other workspaces; never sends anything.

## Owner decisions

- Audit decision 3 / Q1 (3 Dec 2026): invoice manually; per-workspace plan limits set by the platform admin (users, messages, AI and voice spend); Razorpay subscriptions later. Q5: sales-led onboarding (platform admin creates workspaces), self-serve deferred.
- Phase A decision 22: suspended workspace queue held; cancel messages held over 7 days on reactivation; over 7 days of suspension: campaigns stay paused, overdue steps and webhooks cancelled. Decision 24: Voice bots hidden on the Modules page unless the workspace has bots.
- B21 (13 Dec 2026): no hash chain in v1; keep the platform audit forever; view/filter only, no export.
- Demo (5 Dec 2026): contextual prefill first; demo script runs locally and on production as a separate "Demo" workspace with reset/remove; medium data with role logins; one fixed password from `DEMO_PASSWORD` (required on production); random valid Indian mobiles with no warnings.
- 8 Dec 2026: there was no live customer tenant then ("don't worry about current data") — superseded since UNext and Unnati Vidya went live on 15–16 Dec.
- 15 Dec 2026: UNext's Communications email modules (enabled at creation) kept on.

## Done

| Item | Status | Release |
|---|---|---|
| **One default per list (INT-13):** partial unique indexes (0242) and `src/lib/server/one-default.ts`. Where a list had two, the one in use stays; a second default assignment rule is paused. A default rule brought back from the recycle bin beside another comes back paused, with a notice. `scripts/one-default-smoke.ts` (27 checks) | reviewed, 1 Jan 2027 (release C of the audit) | not deployed |
| **Saving workspace settings changes only what was changed (INT-18):** two admins who save different settings no longer undo each other. Use `src/lib/repositories/tenant-flags.ts` for anything in `featureFlags`; never write the whole object | reviewed, 1 Jan 2027 (release C of the audit) | not deployed |
| **Database rules (DB-19, AUTHZ-10):** 0243 gives time columns their zone, money exact columns, ten status columns a fixed list of values, and four links a foreign key. A daily job (`workspaceLinks.check`) looks for links that point into another workspace or at nothing; it changes nothing and reports. `scripts/database-rules-smoke.ts` | reviewed, 1 Jan 2027 (release C of the audit) | not deployed |
| **Unlock a person (AUTH-15):** People shows who is held back at sign-in; Unlock asks for a reason and is in the audit log. Two-factor and passwords stay as they are | deployed 1 Jan 2027 (release B of the audit) | `sha-488722ca` |
| **Leaving a support visit asks for the two-factor code (AUTH-03; owner, 1 Jan 2027: "Ask for the two-factor code"):** Exit puts the Super Admin back into the session the visit was started from, and never makes a new one. A backup code works, a remembered browser doesn't skip it. Five wrong codes end the visit; "End visit and sign in again" needs no code. When the admin's own session has ended meanwhile (idle for an hour), Exit goes to the sign-in page. Every try and every end is in the platform audit log with the address. `src/app/api/platform-admin/exit-impersonation`, `impersonation-banner.tsx`, `scripts/support-session-exit-smoke.ts` | deployed 1 Jan 2027 (release A of the audit) | `sha-a0400668` |
| **What needs attention (old checklist #19, #260; 27 Dec 2026):** (also says when a workspace's modules were never checked and when an app version waits for review) Super Admin › Overview lists what needs a look, worst first, each line a link to its page: app, worker and paused queues, failed jobs, database changes, modules, email, requests for a module, approvals, marketplace apps that ask for more rights, impersonation sessions not reviewed. What is fine takes one line. Each check stands alone: one that fails says “Not checked”, never “fine” (`src/lib/server/platform-attention.ts`, `GET /api/platform-admin/attention`; read-only) | deployed 28 Dec 2026 | `sha-2a316c8` |
| **People (PA-9; 27 Dec 2026):** Super Admin › People finds somebody in any workspace by name or email and says why they can't sign in: switched off, workspace suspended, invited, has to choose a password; also the role, two-factor and the last sign-in. It changes nothing. A workspace's own Users table shows who is switched off, and offers Impersonate only for active people. `src/lib/server/platform-people.ts`, `scripts/platform-people-smoke.ts` | deployed 28 Dec 2026 | `sha-2a316c8` |
| **Pause and resume a job queue (old checklist #160; 25 Dec 2026):** Super Admin › Failed jobs: each of the worker's four queues can be paused (reason and the typed word PAUSE) and resumed. Running jobs finish, nothing new starts, scheduled jobs run once at the resume; the pause is kept in Redis, so it survives a restart and a deploy. Who, when and why is on the page and in the platform audit log; `/api/health` lists `pausedQueues` (its `status` doesn't change) and the 5-minute ops check reports `queue:<name>:paused` until the resume. Sign-in, password and invitation email never goes through these queues. `src/lib/server/job-queue-pause.ts`, `scripts/queue-pause-smoke.ts`. **Resume every queue before rolling back to an older version.** Also: `scripts/check-migrations-lint.ts` (#149; `npm run db:lint-migrations`, a CI step) and `scripts/release-notes.ts` (#152, #167; `npm run release:notes`) | deployed 27 Dec 2026 (`sha-9b80988`) | — |
| Module entitlements, lifecycle, health badges, emergency suspension CLI, impact preview, per-handler module gating (444 handlers audited 29 Sep), provisioning saves entitlements in one transaction | deployed | Sep–Oct 2026 |
| Phase A A5 module availability, unbuilt modules off by default, dead settings removed | deployed | `c606f5e` |
| B09 module/provisioning/bootstrap/emergency hardening, B21 platform audit (suspend/reactivate and networks no longer 500; global security policy PATCH works) | deployed | `c606f5e` / `0373aa6` |
| Communications Super Admin screens (controls, platform email, credits, routing, reputation, email health) | deployed | `sha-7eafaae` |
| Demo workspace D1–D13 | deployed (code); Demo Tenant data partly removed by 0206 | `c606f5e` |
| **Compact rework (23–24 Dec 2026):** every Super Admin page uses the shared header, tiles, sections and status pills; raw codes and column names are in plain words (code kept small or as a tooltip; `platform-admin/jobs/words.ts`); filters on one line; "Find a module" on a workspace's Modules; Email credits opens a workspace in six parts; typed confirmation words unchanged | deployed 25 Dec 2026 (`b0b244f`) | [UI_REVIEW_2](../UI_REVIEW_2_2026-12-23.md#build-status) |
| **Loose ends (24 Dec 2026):** the first-run page (`/bootstrap`) has the sign-in look and plain words; Failed jobs keeps its health card from the first paint (layout shift 0.15 → about 0.02); browser tab titles follow the menu ("Workspaces", "Failed jobs", "Email health"); the marketplace window now says what the server does: blocking a workspace stops new installs only. The worker removes leftover schedules of jobs it does not know when it starts | deployed 25 Dec 2026 (`b0b244f`) | [UI_REVIEW_2](../UI_REVIEW_2_2026-12-23.md#build-status), [DESIGN_SYSTEM](../DESIGN_SYSTEM.md) |
| **What still uses a setting, before it is deleted (old checklist #116, #263; built 27 Dec 2026):** the delete windows of teams, sales groups, permission templates, call scripts, call outcomes and their groups, task playbooks, activity types, integrations, snippets and marketplace apps (uninstall) name what is set up with them (`GET /api/settings/used-by?thing=…&id=…`, admins only). It warns and doesn't block. For a permission template it names the people, roles and sales groups that lose it, because fields it hid show again. Automations are searched by the id in their steps. `src/lib/server/used-by.ts`, `src/components/common/used-by-note.tsx`, `scripts/used-by-smoke.ts`, `tests/used-by.test.ts` | deployed 28 Dec 2026 | `sha-2a316c8` |
| **People: two actions (PA-9; 28 Dec 2026):** the row menu in Super Admin › People has **Send invitation again** (invited, not in yet) and **Reset two-factor sign-in** (two-factor is on). Both ask for a reason, which goes into the platform audit log and into the workspace's own. Never for a Super Admin or an account without a workspace; an invitation isn't sent for a suspended workspace. A reset signs the person out everywhere, removes backup codes and trusted devices, and emails them that it was turned off. | locally tested, 28 Dec 2026 | no migration; `platform-people-actions.ts`, `scripts/platform-people-smoke.ts` |
| **Notices about email problems (G-10; 28 Dec 2026):** every Super Admin gets a notice in the CRM when sending email has a problem that lasts, and one when it is over. The Super Admin area now has the bell for them (next to the logo; on a phone in the top bar). See [communications-email](communications-email.md#done). | locally tested, 28 Dec 2026 | job `communications.emailAlerts`, every 5 minutes |

## Pending

- **Reseed the Demo Tenant** (0206 removed its 800 manual call/email activities and unlinked 200 tasks) (P2 ledger 16 Dec).
- PA-1 billing: plans, subscriptions, GST invoices, payments ("Plan" is a label) — Razorpay after launch; per-workspace plan limits for AI, voice and API spend (PA-5, SAAS-5) (audit §4.4; decision 3).
- PA-3/SAAS-1 workspace-level trial/expiry and self-serve signup (deferred, Q5).
- PA-4 region settings, education starter template, welcome email (phase C).
- PA-7/H3 sandbox workspaces still send real messages; sandbox sink + banner (phase C/MH-10).
- PA-9/PA-8: ~~find a user across workspaces~~ (27 Dec 2026, see Done); ~~actions from Super Admin (send an invitation again, reset two-factor)~~ (28 Dec 2026, see Done); still open: a notice to the customer when somebody enters their workspace.
- BE-26/PA-2 off-boarding a workspace (146 workspace FKs don't cascade; 19 tables have no FK) (audit §4.2).
- Piece 3 Batch D PA-07/PA-08: Super Admin workspace search/filters (Controls, Email domains, Credits) and the per-workspace Email onboarding panel on Controls — production accepted (`05c5c97`, 22 Dec) (see [communications-email.md](communications-email.md)).
- UI-20: menu groups, plain words, environment and trial states, readable audit log: locally tested, browser checked, 23 Dec 2026. Open: domain and logo settings inside the workspace page.
- Not-built modules (Counseling G4/MH-12, Quality Management, MCP server) and module-aware workers/seeders/datasets, usage telemetry, packaging and contract tests (platform-admin review 29 Sep; old checklist modules 14, 19, 21, 22 — verified 22 Dec 2026; DevOps module 20 is now mostly built: CI, deploy, rollback, Sentry, settings check).
- Old Supabase-era admin pages `rate-limits`, `retention`, `usage`: settled 22 Dec 2026 — each now reads real API routes (`rate-limits/stats`, `retention/policy` + `retention/enforce`, `usage/overview`); a browser look is still owed.
- ~~Platform admins' 2FA enrolment on production~~ done (owner, 26 Dec 2026).

## Known issues / risks

- Catalogue visibility ≠ feature completion (28+ switches; Product Catalog module checklist was 6/20 complete in Sep).
- `isModuleEnabledForTenant` reads through RLS; system contexts must use system reads.

## Where the code is

`src/app/platform-admin/`, `src/app/api/platform-admin/`, `src/lib/server/{admin,admin-modules,platform-modules,module-entitlements,module-lifecycle,module-health,module-impact,module-emergency,platform-audit,platform-audit-read,tenant-suspension,usage-limits,entitlements,user-onboarding}.ts`, `src/lib/{module-availability,module-dependencies,module-access,tenant-provisioning}.ts`, `scripts/module-emergency.ts`, `scripts/demo-workspace.ts`, `scripts/demo/`, `scripts/audit-module-gates.cjs`.

## Older sources

`PLATFORM_ADMIN_MODULE_REVIEW.md`, `VPS_MODULE_EMERGENCY.md`, `communications-phase-0/B09_*`, `B21_PLATFORM_AUDIT_*`, `phase-a/d-demo-prefill.md`, `phase-a/a5-data-settings.md`, `product-readiness-audit/05-admin-saas.md`, `00_ROADMAP.md`.
