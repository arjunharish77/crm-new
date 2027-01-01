# Old LeadSquared gap checklist — verified status

The archived `LEADSQUARED_GAP_CHECKLIST.md` (September 2026; 350 items ticked, **301 unticked**) was the old source of truth. On **22 Dec 2026** every unticked item was checked against the code (routes, pages, server modules, migrations, tests, CI and deploy scripts) and the current module docs. Each item now has a verdict. Real gaps are in [BACKLOG.md](BACKLOG.md#leadsquared-checklist-gaps-verified-22-dec-2026), grouped by module. Full item text: `docs-archive/crm-repo/root/LEADSQUARED_GAP_CHECKLIST.md`.

**How far to trust a verdict:** these are code-reading verdicts (does the route, page, table or test exist and cover the item?). They are not browser or production acceptance. "Done" means built in the code, deployed with the releases up to `05c5c97` unless a note says *local*. On 23 Dec 2026 the UI, reports and rewards-report items were checked again after that day's build; *Local* means locally tested and not released. Anything marked *unverified* inside a note needs a closer look before you build on it.

| Verdict | Meaning | Count |
|---|---|---|
| Done | Built; nothing needed from this item | 41 |
| Partly done | Some of it built; the note says what is left | 152 |
| Missing | Not built | 92 |
| Obsolete | No longer applies (Supabase era) | 2 |
| Declined | Declined earlier on purpose | 1 |
| Rubric | Per-module acceptance rubric, not a task | 13 |
| **Total** | | **301** |

| Section | Done | Partly | Missing | Other |
|---|---|---|---|---|
| Enterprise Completion Standard | 0 | 0 | 0 | 11 |
| Phase 0 — Foundation | 0 | 8 | 0 | 0 |
| Gamification & Payouts | 0 | 3 | 1 | 2 |
| Forms and CRM Placement | 1 | 3 | 1 | 0 |
| Priority Module 1 — Tasks | 0 | 0 | 1 | 0 |
| Priority Module 9 — Data Platform, Integrations, and Governance | 3 | 11 | 0 | 0 |
| Priority Module 12 — Product Catalog and Enrollment/Application Management | 0 | 9 | 5 | 0 |
| Priority Module 13 — Partner Portal 2.0 and Channel Management | 1 | 10 | 9 | 0 |
| Priority Module 14 — Learning and Counseling Operations | 1 | 4 | 15 | 0 |
| Priority Module 15 — Telephony and Call Center Operations Upgrade | 8 | 5 | 0 | 0 |
| Priority Module 16 — Marketplace and App Ecosystem | 1 | 4 | 0 | 1 |
| Priority Module 18 — Security, Compliance, and Enterprise Admin | 2 | 7 | 1 | 0 |
| Priority Module 19 — Quality Management and Supervisor Coaching | 0 | 0 | 19 | 0 |
| Priority Module 20 — Testing, Release Management, and DevOps Operations | 6 | 13 | 1 | 0 |
| Priority Module 21 — Tenant Module Entitlements and Modular Platform | 1 | 4 | 7 | 0 |
| Priority Module 22 — MCP Server: AI Agent Interface | 0 | 0 | 19 | 0 |
| Enterprise Upgrade Audit — Existing Functionality Depth | 8 | 61 | 13 | 2 |
| Automations | 2 | 3 | 0 | 0 |
| Reporting, Dashboards, and Governance | 7 | 0 | 0 | 0 |
| Navigation, UI, and Design Quality | 0 | 7 | 0 | 0 |

## Enterprise Completion Standard

| # | Item (shortened) | Verdict | Evidence / what is left |
|---|---|---|---|
| 1 | Module can be enabled/disabled per tenant and respects module dependencies, role permissions, field permissions,… | Rubric | Per-module acceptance rubric; use when a module is reviewed |
| 2 | Module has a focused workspace UI with list/search/filter, create/edit/detail flows, bulk actions where relevant,… | Rubric | Rubric |
| 3 | Module has admin settings for lifecycle/status values, templates, ownership/assignment, required fields,… | Rubric | Rubric |
| 4 | Module uses dynamic dropdown-backed selectors for all picklist/lookup/condition fields, including multi-select where… | Rubric | Rubric |
| 5 | Module supports Views, advanced filters, reports, dashboards, exports, automations, audit logs, notifications, and… | Rubric | Rubric |
| 6 | Module has clear state machines for irreversible or sensitive transitions, with server-side guards, idempotency,… | Rubric | Rubric |
| 7 | Module handles empty, loading, error, permission-denied, disabled-module, stale-data, and background-processing… | Rubric | Rubric |
| 8 | Module has API coverage for GET/POST/PATCH/DELETE including auth negative cases, RBAC, tenant isolation, validation… | Rubric | Rubric |
| 9 | Module has performance controls | Rubric | Rubric |
| 10 | Module has seed/demo fixtures that look meaningful for a live sales/admissions demo and that can be regenerated… | Rubric | Rubric |
| 11 | Module has documentation/runbook notes for setup, env vars/connectors, worker dependencies, migrations,… | Rubric | Rubric |

## Phase 0 — Foundation

| # | Item (shortened) | Verdict | Evidence / what is left |
|---|---|---|---|
| 12 | Add a canonical module registry in code and database so sidebar items, API guards, workers, settings, seeders,… | Partly done | Module catalogue + `TenantModuleEntitlement`, `module-access.ts`, Platform admin › Modules/Module bundles drive nav and API guards. Workers, seeders and report/export datasets don't read it (#170, #174, #175) |
| 13 | Add tenant bootstrap checklist | Partly done | Create-tenant dialog with module choice; onboarding readiness (`api/onboarding/readiness`). No migrate/verify-health/demo-credential steps |
| 14 | Add shared lookup/value-label resolver used by UI, exports, reports, audit logs, notifications, filters,… | Partly done | Friendly names done surface by surface (UI rounds); no single shared resolver service. Same as #204 |
| 15 | Add shared tenant formatting service for timezone, date/time, currency, number formatting, fiscal year, and locale | Partly done | `getDisplaySettings` + MF-01 workspace time zone (`05c5c97`). Fiscal-year setting not found |
| 16 | Add global condition metadata service for fields/operators/values across modules, with dynamic picklist values,… | Partly done | Field/operator metadata (`getSmartViewFields`, `FilterColumnEntry`) shared by Views and filters; automations/forms not on one service |
| 17 | Add shared action permission registry for sensitive actions | Partly done | Privileged action requests (`api/privileged-action-requests`, Platform admin › Privileged actions), step-up for some actions; not one registry covering payouts, model promotion, campaign launch |
| 18 | Add central background-job registry | Partly done | `job-queue.ts` job definitions, Platform admin › Jobs + dead letters; jobs don't declare a required module (#175) |
| 19 | Add a production readiness dashboard combining migrations, schema freshness, API smoke status, worker queues, Redis,… | Partly done | Separate pages: Schema status, Module health, Jobs, `/api/health`, Communications health; no single readiness dashboard |

## Gamification & Payouts

| # | Item (shortened) | Verdict | Evidence / what is left |
|---|---|---|---|
| 20 | Full RBAC lockdown across all ~103 existing API routes — only new routes plus a targeted set of the most sensitive… | Done (25 Dec 2026, locally tested) | `scripts/access-matrix-smoke.ts` calls every route with every role |
| 21 | End-to-end verification of PDF generation against a real Supabase Storage bucket — the pure numbering/tax-split… | Obsolete | Supabase Storage is gone; invoice PDFs are rendered by `invoice-pdf.tsx` and stored in app files (S3). A real-file browser check of a partner invoice is the only follow-up |
| 22 | Migrations `0001`–`0007` in `migrations/` have not been applied to the real database — run them manually in the… | Obsolete | Supabase era; migrations now run through `deploy.sh` on the VPS (0001–0207 applied) |
| 23 | Add payout operational risk controls | Partly done | Approve, hold, release-hold, mark-paid (payment reference), adjustments, statements exist (`api/payouts/[id]/*`). Not found: duplicate-payout detection, cycle lock, recalculation preview, approver ≠ creator |
| 24 | Add payout reconciliation workflow | Missing | No payout reconciliation (finance upload, matching, partial/failed/reversed payments) |
| 25 | Add gamification economy controls | Partly done | Reward redemptions exist (`api/gamification-redemptions`). No point-liability view, stock, expiry, adjustment approval or suspicious-pattern checks |

## Forms and CRM Placement

| # | Item (shortened) | Verdict | Evidence / what is left |
|---|---|---|---|
| 26 | Add form version lifecycle | Partly done | Draft, publish, versions, restore (`api/forms/[id]/{draft,publish,versions,restore}`). Not found: submission→version link, per-version embed snippet, publish notes |
| 27 | Add enterprise form security | Partly done | Honeypot, rate limit and origin check in `forms-postgres.ts`. Missing: signed hidden context, file-upload limits, consent evidence (MH-6, B4-4) |
| 28 | Add multi-step form builder with conditional sections/tabs, progress indicators, save-and-resume tokens, partial… | Done | Conditional sections/tabs, save-and-resume (`api/public/forms/[identifier]/progress`), Form drop-off report |
| 29 | Add dynamic field components | Partly done | Basic field types incl. file/hidden; no lookup search, dependent dropdowns or catalogue pickers (MH-6) |
| 30 | Add form submission operations | Missing | No submission review queue / approval before record creation / correction-resubmit |

## Priority Module 1 — Tasks

| # | Item (shortened) | Verdict | Evidence / what is left |
|---|---|---|---|
| 31 | Forward-looking, not yet applicable (moved here from the former "### Tasks" Enterprise-Upgrade-Audit subsection,… | Missing | Not applicable until applicant/counselling contexts exist (phase E) |

## Priority Module 9 — Data Platform, Integrations, and Governance

| # | Item (shortened) | Verdict | Evidence / what is left |
|---|---|---|---|
| 32 | Add OAuth/app connector registry | Partly done | Marketplace apps: installs, encrypted secrets, diagnostics, usage, health overview. No OAuth or sync engine v2 (connector framework, round-2 wave 5) |
| 33 | Add import governance | Partly done | Import wizard (Piece 4): staged validation, duplicate strategy, partial-failure report. Rollback/cancel and approval for destructive imports open |
| 34 | Add dedupe and merge center for leads, opportunities, partners, users, and accounts if added later | Done | Dedupe centre: rules, scan, matches, merge, unmerge, audits (`api/dedupe/*`, Settings › Data › Duplicates), with a choice per field before merging (local, 23 Dec 2026) |
| 35 | Add data quality rule engine | Partly done | Data-quality and data-quality-history reports; no rule engine (required fields by stage, stale/invalid rules) |
| 36 | Add consent and privacy governance | Partly done | Retention policies + enforcement, privacy requests (`api/governance/gdpr`), consent history, masking. Lawful-basis metadata and the B4 consent/erasure work open |
| 37 | Add backup and restore runbook plus admin visibility | Done | `docs/runbooks/BACKUP_AND_RESTORE.md`, nightly + offsite backup, weekly restore test, heartbeats (Better Stack set-up owed). No in-app freshness view (heartbeat replaces it) |
| 38 | Add audit and compliance dashboards | Partly done | Security › Audit log (review, comments, legal hold), Platform audit logs, Privileged actions, Impersonation review. No login-failure / export-activity dashboard Done locally 25 Dec 2026: Sign-in activity and Export activity pages. |
| 39 | Add SSO and enterprise identity backlog | Partly done | SCIM v2, MFA + trusted devices, session list/revoke, security policies. SAML/OIDC and domain verification missing (MH-13) |
| 40 | Add tenant environment controls | Partly done | Maintenance banner, module/feature gates, suspend tenant. Sandbox cloning + seed labelling missing (PA-7/H3) |
| 41 | Add data catalog | Partly done | Settings › Analytics › Data catalog. Field usage impact and safe deprecation = #212 |
| 42 | Add observability dashboard | Partly done | Jobs, Module health, Rate limits, Usage pages; host checks in `ops-check.sh` (local). No API latency / slow-query view |
| 43 | Add security hardening tasks | Done (25 Dec 2026, locally tested) | Origin check in `src/proxy.ts`, secret redaction, phase A review, access check of every route (#213, #214) |
| 44 | Add performance hardening tasks | Partly done | Lists paginated; N+1 audit, count strategy, index review open (phase F BE-20) |
| 45 | Add tests for API key scopes, webhook signature failures, connector secret redaction, import/export governance,… | Done | Covered by existing suites (old note: "substantially covered, not one named suite") |

## Priority Module 12 — Product Catalog and Enrollment/Application Management

| # | Item (shortened) | Verdict | Evidence / what is left |
|---|---|---|---|
| 46 | Add course/specialization dropdowns on lead, opportunity, application, forms, imports, reports, views, automations,… | Partly done | Catalogue programmes/entities and course pickers in leads/opportunities/applications; not in every builder (UNext MUJ Course dropdown open) |
| 47 | Add UTM and acquisition metadata as first-class fields for lead and opportunity/application context | Partly done | UTM fields (the tracking script was removed 1 Jan 2027, decision D11); gclid/fbclid capture on forms open (MH-6) |
| 48 | Add eligibility rule builder | Partly done | Eligibility check per application (`api/applications/[id]/eligibility`); location, nationality, work experience, prerequisites open |
| 49 | Add application stage workflow | Partly done | Stage + workflow routes; prerequisites, fee/approval gates, SLA processing open |
| 50 | Add offer/admission workflow | Missing | Offer workflow: schema only (migration 0101); MH-14 phase E |
| 51 | Add payment/fee milestone tracking | Missing | Fee milestones: schema only (0101); MH-5 phase E |
| 52 | Add application detail page with applicant summary, course/program context, stage timeline, documents, payments,… | Partly done | Application detail page with stage, documents, reminders; payments and communications panels missing |
| 53 | Add lead/opportunity conversion into application records, preserving source attribution, owner, partner, activities,… | Partly done | *Local, 23 Dec 2026.* Applications tab on leads and opportunities built; a carry-over conversion flow not built |
| 54 | Add application-aware automations | Missing | Application triggers in automations (MH-7) |
| 55 | Add application actions to automations | Missing | Application actions in automations (MH-7) |
| 56 | Add application-aware reports and dashboards | Partly done | *Local, 23 Dec 2026.* Admissions funnel built; offers, fees and decisions have no data to report on |
| 57 | Add permission model | Partly done | `assertApplicationAccess` record access; no granular verify/offer/fee permissions |
| 58 | Add import/export support for catalog, applications, documents metadata, payment milestones, and stage history with… | Missing | No import/export for applications, documents or milestones |
| 59 | Add tests for catalog value filtering, application number uniqueness, stage workflow rules, eligibility checks,… | Partly done | Application tests exist for stages/documents; offers/fees untested (not built) |

## Priority Module 13 — Partner Portal 2.0 and Channel Management

| # | Item (shortened) | Verdict | Evidence / what is left |
|---|---|---|---|
| 60 | Add partner onboarding workflow | Missing | Partner invites exist (Add partner login); no onboarding/KYC/contract workflow |
| 61 | Add partner organization console | Partly done | Partner organisations with multiple logins and a partner dashboard; no branch/location or finance contacts |
| 62 | Add partner role/permission templates | Partly done | Partner primary/member roles + permission templates; no finance/referral-only/auditor templates |
| 63 | Add deal/lead registration | Missing | No deal/lead registration (MH-17) |
| 64 | Add lead/opportunity sharing model | Partly done | Record sharing on opportunities (`canManageSharing`); field/activity/document-level partner visibility not built |
| 65 | Add partner assignment and routing integration | Missing | Distribution rules don't route by partner tier/territory |
| 66 | Add partner tiering and certification | Missing | No partner tiers or certification |
| 67 | Add partner training/content hub | Missing | No partner content hub |
| 68 | Add co-marketing tools | Missing | No co-marketing tools |
| 69 | Add partner performance dashboard | Partly done | *Local, 23 Dec 2026.* Partner performance report added to the per-partner dashboard; deal registration (MH-17) missing |
| 70 | Add partner payout portal enhancements | Done | Partner self-service payouts, invoices, statements, invoice template, org payout projection (`api/partners/me/*`) |
| 71 | Add partner dispute workflow | Partly done | Payout disputes (`api/payout-disputes`, `api/payouts/[id]/disputes`); lead-ownership/attribution disputes missing |
| 72 | Add partner communication preferences | Missing | No partner communication preferences |
| 73 | Add partner-specific Views and reports | Partly done | *Local, 23 Dec 2026.* Partner performance report for admins; no partner-visible Views or scorecards |
| 74 | Add partner document/KYC management | Partly done | Partner change requests carry bank/tax details; no document expiry/verification |
| 75 | Add partner portal admin settings | Partly done | Partner payout settings only; onboarding stages, tiers, registration rules missing |
| 76 | Add partner automation triggers/actions | Missing | No partner automation triggers/actions |
| 77 | Add partner APIs/webhooks for secure external submission | Missing | No partner API/registration endpoint |
| 78 | Add channel governance reports | Partly done | *Local, 23 Dec 2026.* Partner performance covers channel results; which partner first brought a lead needs MH-17 |
| 79 | Add tests for partner hierarchy scope, multi-login payout aggregation, visibility targeting, deal registration… | Partly done | Tests cover partner access/payout aggregation; rest depends on unbuilt features |

## Priority Module 14 — Learning and Counseling Operations

| # | Item (shortened) | Verdict | Evidence / what is left |
|---|---|---|---|
| 80 | Add student profile schema with tenant isolation | Missing | Counselling module not built (G4/MH-12, phase E) |
| 81 | Add counselor workspace with assigned leads/applications, today follow-ups, overdue counseling tasks, hot prospects,… | Missing | Not built |
| 82 | Add student profile enrichment UI | Missing | Not built |
| 83 | Add counseling session workflow | Missing | Not built |
| 84 | Add counseling playbooks for admissions stages | Partly done | Generic task playbooks (Settings › Automation › Task playbooks); no admissions-stage counselling playbooks |
| 85 | Add course recommendation rules using product catalog, eligibility rules, predictive score, preferred campus/intake,… | Missing | Not built |
| 86 | Add application readiness checklist | Partly done | Application document checklist exists; no counselling readiness checklist |
| 87 | Add objection and reason tracking | Partly done | Objection handling in call scripts; no objection/reason tracking on records |
| 88 | Add counselor handoff workflow | Partly done | Reassignment with history exists; no counselling hand-off notes/acceptance |
| 89 | Add parent/guardian communication tracking | Missing | No parent/guardian model (UX-73/74, UI-23 needs product/privacy decisions) |
| 90 | Add counseling-aware automations | Missing | Not built |
| 91 | Add counseling automation actions | Missing | Not built |
| 92 | Add counseling outputs to lead/opportunity/application detail pages | Missing | Not built |
| 93 | Add counseling fields to Views, reports, dashboards, exports, filters, smart conditions, distribution rules,… | Missing | Not built |
| 94 | Add counselor productivity dashboards | Done | *Local, 23 Dec 2026.* Counsellor day summary and performance reports (CP1–CP12) |
| 95 | Add counseling quality analytics | Missing | Not built |
| 96 | Add permissions | Missing | Not built |
| 97 | Add data governance | Missing | Not built |
| 98 | Add imports for student profiles, education history, exam scores, preferences, and counseling outcomes with… | Missing | Not built |
| 99 | Add tests for profile permissions, course recommendation eligibility, readiness checklist status, counseling session… | Missing | Not built |

## Priority Module 15 — Telephony and Call Center Operations Upgrade

| # | Item (shortened) | Verdict | Evidence / what is left |
|---|---|---|---|
| 100 | Add telephony provider management | Done | Settings › Integrations › Phone system: provider cards, encrypted credentials, test tab, signed call updates |
| 101 | Add call center workspace | Done | Call centre workspace (`dashboard/call-center`, `api/call-center/workspace`), agent availability |
| 102 | Add click-to-call from lead, opportunity, task, activity, view row actions, and global search, with permission… | Partly done | Lead, opportunity, lead list, tasks, applications have click-to-call; Views row menus and global search (when one lead matches) built 25 Dec 2026, local |
| 103 | Add automatic activity/task creation from call outcomes, including missed-call follow-up, no-answer retry, callback… | Done | Call outcomes create activities and callbacks (Settings › Calling › Outcomes; disposition activity) |
| 104 | Add call queues and routing | Done | Call queues incl. inbound/missed/callback (`api/call-queues`, Compliance & queues tab) |
| 105 | Add call campaigns | Partly done | Call campaigns with scripts, dispositions, retries, analytics (old note: 7 of 8 sub-items); power dialler open |
| 106 | Add IVR/webhook event ingestion | Done | Call-update ingestion: statuses, recordings, transfers (`telephony-call-updates.ts`, `telephony-webhook.ts`) |
| 107 | Add callback scheduler integration with Tasks calendar, reminders, notification center, queue prioritization, and… | Done (25 Dec 2026, locally tested) | A callback time on an outcome makes a task on that day: it shows in the Tasks calendar, My day and reminders |
| 108 | Add telephony automations | Done | `CALL_ANSWERED`, `CALL_COMPLETED`, `CALL_MISSED` events emitted (`telephony-webhook.ts`) |
| 109 | Add telephony automation actions | Partly done | Generic automation actions apply; no telephony-specific actions (assign to queue, escalate) |
| 110 | Add compliance and consent controls | Partly done | Consent, DND/suppression, quiet hours, blocked-call explanation built; recording notice open (B4-7, D10) |
| 111 | Add reports and dashboards | Done | Telephony call performance and call-volume trend reports, campaign analytics |
| 112 | Add tests for webhook signature validation, inbound caller matching, disposition mandatory fields, activity/task… | Done | Telephony test suites (signatures, caller matching, dispositions, hidden numbers) |

## Priority Module 16 — Marketplace and App Ecosystem

| # | Item (shortened) | Verdict | Evidence / what is left |
|---|---|---|---|
| 113 | Add app event bus integration | Done | App events use the webhook event vocabulary (`marketplace-events.ts`, `api/v1/apps/automation-events`) |
| 114 | Add app usage and limits | Partly done | Per-app usage (`api/marketplace/apps/[id]/usage`) and diagnostics; no tenant quotas |
| 115 | Add marketplace security controls | Partly done | Trust level, suspected outages, pending-version review in Platform admin › Marketplace; no permission diff on upgrade |
| 116 | Add app uninstall safeguards | Done | 27 Dec 2026 (locally tested): the uninstall window names the automations and other setups that use the app |
| 117 | Add app-managed fields and objects | Declined | Explicitly declined earlier (old checklist note) |
| 118 | Add tests for app install permissions, secret redaction, webhook signing, event delivery retries, uninstall… | Partly done | Marketplace install/secret/webhook tests exist; uninstall safeguards untested (not built) |

## Priority Module 18 — Security, Compliance, and Enterprise Admin

| # | Item (shortened) | Verdict | Evidence / what is left |
|---|---|---|---|
| 119 | Add enterprise identity settings | Partly done | SCIM provisioning built; SSO, domain verification, JIT role mapping missing (MH-13) |
| 120 | Add permission review center | Built locally (25 Dec 2026) | Settings › Users & access › Access check: what one person can see and do, and which role or template decides it; `scripts/access-review-smoke.ts` |
| 121 | Add compliance audit dashboards | Partly done | Same as #38 Done locally 25 Dec 2026: same pages as #38. |
| 122 | Add data retention policies | Partly done | Per-tenant retention policies, enforcement, legal hold; purge approval and exceptions missing |
| 123 | Add data subject/privacy workflows | Partly done | Privacy requests with export download; erasure engine (ADM-15, B4) missing |
| 124 | Add encryption and key management backlog | Partly done | Keyring, envelope encryption, rotation (G5) done; field-level encryption not built |
| 125 | Add sensitive-field classification | Partly done | Sensitive export fields + export rules; no classification across all fields |
| 126 | Add IP allowlist and network policy | Done | Security › Networks (sign-in IP allowlist), API-key allowlist; webhook allowlist not applicable |
| 127 | Add platform admin tenant controls | Done | Suspend tenant, maintenance banner, usage, module health, impersonation review |
| 128 | Add tests for tenant isolation, RBAC matrix, SSO/MFA policy behavior, session revocation, privileged action guards,… | Partly done | Tests for MFA, sessions, impersonation exist; RBAC matrix and isolation check built 25 Dec 2026 (#213, #214) |

## Priority Module 19 — Quality Management and Supervisor Coaching

| # | Item (shortened) | Verdict | Evidence / what is left |
|---|---|---|---|
| 129 | Add quality management schema with tenant isolation | Missing | Quality management module not built |
| 130 | Add QA scorecard builder | Missing | Not built |
| 131 | Add review queue workspace for calls, activities, counseling sessions, cases, partner interactions, and… | Missing | Not built |
| 132 | Add automatic sampling rules | Missing | Not built |
| 133 | Add manual review flow | Missing | Not built |
| 134 | Add call/session playback and evidence handling | Missing | Not built |
| 135 | Add calibration workflow | Missing | Not built |
| 136 | Add coaching plan workflow | Missing | Not built |
| 137 | Add performance improvement plan workflow for repeated quality gaps | Missing | Not built |
| 138 | Add agent/counselor feedback experience | Missing | Not built |
| 139 | Add quality dispute workflow | Missing | Not built |
| 140 | Add quality analytics | Missing | Not built |
| 141 | Add supervisor dashboards | Missing | Not built |
| 142 | Add automation triggers/actions | Missing | Not built |
| 143 | Add quality signals to predictive scoring and next-best action | Missing | Not built |
| 144 | Add role permissions | Missing | Not built |
| 145 | Add notifications | Missing | Not built |
| 146 | Add export/report governance | Missing | Not built |
| 147 | Add tests for scorecard versioning, weighted score calculations, critical failure behavior, sampling rules, review… | Missing | Not built |

## Priority Module 20 — Testing, Release Management, and DevOps Operations

| # | Item (shortened) | Verdict | Evidence / what is left |
|---|---|---|---|
| 148 | Add CI pipeline for every pull/merge | Done | `.github/workflows/ci.yml`: lockfile, env check, tsc (CRM + comm), lint, tests, seed + isolation check, build, API regression smoke; `codeql.yml` |
| 149 | Add migration safety checks | Partly done | `check-migrations-applied.js` (applied/checksum) + Platform admin › Schema status; no duplicate-number or destructive-SQL lint Done locally 25 Dec 2026: `scripts/check-migrations-lint.ts`, also a CI step. |
| 150 | Add seeded data governance | Partly done | `demo:seed`/`demo:reset`, `ci-seed.ts`, `db-seed-local.js`; no fixture versioning/synthetic labels |
| 151 | Add staging/demo environment workflow | Missing | No staging/demo environment |
| 152 | Add release checklist automation | Partly done | `preflight-upgrade.sql`, deploy pre-checks, migration check; release notes/env diff not automated Done locally 25 Dec 2026 for release notes and the settings diff: `scripts/release-notes.ts`. |
| 153 | Add deployment pipeline for VPS | Done | `deploy/vps/scripts/deploy.sh` (build, migrate, restart, health) + `deploy-communications.sh` |
| 154 | Add rollback runbook and tooling | Done | Image-tag rollback (`deploy.sh <previous sha>`), OPERATIONS runbook |
| 155 | Add service health monitoring | Partly done | `/api/health`, comm `/readyz`, `ops-check.sh` (built locally, not installed); no provider monitors |
| 156 | Add error tracking | Done | Sentry server + client (`instrumentation.ts`, `instrumentation-client.ts`, `api/monitoring`) |
| 157 | Add performance monitoring | Partly done | Queue depth real; no latency/slow-query/page-timing monitoring |
| 158 | Add uptime and synthetic checks | Partly done | Better Stack keyword check planned (MONITORING.md, owner set-up owed); no user-flow synthetic checks |
| 159 | Add log management | Partly done | Log rotation (B2-2, local), some structured logs, request id in `proxy.ts`; no central log search |
| 160 | Add worker operations | Partly done | Dead-letter page, retry failed, graceful SIGTERM; no pause/resume queue control Pause and resume built locally 25 Dec 2026; retry from the page still open. |
| 161 | Add database operations runbook | Partly done | OPERATIONS §1.1–1.3, backup/restore runbook, retention jobs; vacuum/index review guidance thin |
| 162 | Add release approvals | Done | By process: owner approval rules in WORKING_RULES + LEDGER entries (no tooling needed) |
| 163 | Add feature flag system | Partly done | Per-tenant module/feature gates (`assertFeatureEnabled`, comm gates); no user scope or rollout % |
| 164 | Add environment/config validation | Done | `settings-check.ts` at start-up, `secret-key-check.ts`, CI `env:check` |
| 165 | Add browser verification suite | Partly done | 51 `ui-*.cjs` browser smokes exist but aren't run in gates; no maintained Playwright suite |
| 166 | Add security/regression suite | Partly done | Auth negative, isolation, webhook signature tests, and the access check of every route (#213), which has its own CI step |
| 167 | Add release documentation templates | Partly done | LEDGER entries carry deploy notes; no release template Done locally 25 Dec 2026: `scripts/release-notes.ts` prints the release entry. |

## Priority Module 21 — Tenant Module Entitlements and Modular Platform

| # | Item (shortened) | Verdict | Evidence / what is left |
|---|---|---|---|
| 168 | Add tenant creation wizard with module selection, default bundle templates, dependency warnings, user/partner… | Partly done | Create-tenant dialog with modules + module bundles; limits and connector choices missing |
| 169 | Add frontend navigation gating | Done | Navigation gating on module access (`useModuleEnabled` and friends) |
| 170 | Add module-aware migrations and seeders | Missing | Seeders not module-aware |
| 171 | Add module usage telemetry | Missing | No module usage telemetry |
| 172 | Add module billing/readiness metadata | Partly done | Trial end date (Sep 2026); plan tier, limits, enforcement missing (PA-1/PA-3) |
| 173 | Add module-aware demo tenant generation | Missing | Demo generation not module-aware |
| 174 | Add module-aware exports/imports/reports/views | Partly done | *Local, 23 Dec 2026.* Report datasets, widgets and report files follow the workspace's modules; imports and Views don't yet |
| 175 | Add module-aware worker registry | Missing | Recurring jobs don't declare module keys |
| 176 | Add module packaging rules | Missing | No module packaging contract |
| 177 | Add module setup checklist framework | Partly done | Workspace onboarding readiness exists; no per-module set-up checklist |
| 178 | Add module data retention defaults and overrides for disabled modules | Missing | No retention rule for disabled modules (data kept) |
| 179 | Add module contract tests requiring every module to expose permission metadata, route guards, seed defaults, API… | Missing | No module contract tests |

## Priority Module 22 — MCP Server: AI Agent Interface

| # | Item (shortened) | Verdict | Evidence / what is left |
|---|---|---|---|
| 180 | Add the MCP protocol transport layer at `src/app/api/mcp/*`, implementing the current MCP spec's Streamable HTTP… | Missing | MCP server not built |
| 181 | Add the `McpConnection` table and its migration | Missing | Not built |
| 182 | Add `USER_DELEGATED` personal tokens | Missing | Not built |
| 183 | Add `APP_CONNECTOR` registered connectors | Missing | Not built |
| 184 | Add the write-policy enforcement point | Missing | Not built |
| 185 | Add the module-contract-driven tool generator | Missing | Not built |
| 186 | Generate correct MCP tool JSON Schemas from each module's existing filter-column/field metadata… | Missing | Not built |
| 187 | Add list-tool pagination following MCP's cursor convention (not a raw page/limit pair) for every generated… | Missing | Not built |
| 188 | Add the knowledge-layer Resources | Missing | Not built |
| 189 | Add a live-record Resource template (`crm://lead/<id>`, `crm://opportunity/<id>`, etc.) so an agent can be handed a… | Missing | Not built |
| 190 | Add guided Prompts for common agentic workflows | Missing | Not built |
| 191 | Add distinct audit attribution | Missing | Not built |
| 192 | Add MCP-specific rate limiting reusing the existing atomic Redis `MULTI`+`EXPIRE NX` primitive (`rate-limit.ts`),… | Missing | Not built |
| 193 | Add platform-admin oversight | Missing | Not built |
| 194 | Add client configurability so this is genuinely plug-and-play in a coding agent's own UI/CLI, not just a… | Missing | Not built |
| 195 | Add a documented, versioned base URL convention per tenant (e.g | Missing | Not built |
| 196 | Add a thin, npm-installable stdio bridge CLI (e.g | Missing | Not built |
| 197 | Add tests | Missing | Not built |
| 198 | Suggested build order (even though the design above covers every module up front) | Missing | Build order for the MCP module (design note) |

## Enterprise Upgrade Audit — Existing Functionality Depth

| # | Item (shortened) | Verdict | Evidence / what is left |
|---|---|---|---|
| 199 | Consolidate module manifests, route definitions, sidebar metadata, permission keys, worker job declarations, report… | Partly done | Module catalogue exists; manifests/routes/jobs/datasets not consolidated into it |
| 200 | Introduce bounded-service folders for load-bearing domains (`leads`, `opportunities`, `tasks`, `views`,… | Missing | No bounded-service folders (phase F code quality) |
| 201 | Create a shared domain-event contract for create/update/delete/status-change events, including event id, tenant id,… | Partly done | `DomainEventOutbox` for some events; no common CRUD event contract |
| 202 | Standardize all list APIs on one pagination/filter/sort contract | Partly done | Lists paginate; no single list contract |
| 203 | Standardize all detail APIs on one include/expand pattern so detail pages do not create N+1 fetch storms for… | Missing | No include/expand pattern on detail APIs |
| 204 | Add a shared lookup hydration layer that resolves users, teams, sales groups, roles, partners, partner orgs, stages,… | Partly done | Same as #14 |
| 205 | Add data-access policy helpers that combine tenant, role, team/sales-group hierarchy, partner organization… | Partly done | Record-access helpers (`useRecordAccess`, partner access); not one combined policy helper |
| 206 | Add a mutation transaction helper with audit log, domain event emission, idempotency, notification enqueue, and… | Partly done | Tenant transactions + audit writes; not one standard helper |
| 207 | Normalize naming and relationship conventions for all new tables | Rubric | Naming convention; apply in review |
| 208 | Add database-level constraints for state machines where feasible, especially payout, invoice, application, campaign,… | Partly done | Check constraints on several status columns; not on every state machine |
| 209 | Add missing indexes for common dashboard/report/filter paths | Partly done | Index review = BE-20 (phase F) |
| 210 | Add schema drift protection between migrations, `SCHEMA.md`, local Postgres, VPS Postgres, and production snapshots | Partly done | `check-migrations-applied.js` + Schema status page; no SCHEMA.md/snapshot comparison |
| 211 | Add data migration/backfill checklist for every schema change | Rubric | Process rule for schema changes; apply in review |
| 212 | Add custom-field lifecycle governance | Partly done | 27 Dec 2026 (locally tested): before a delete, an admin sees how many records have a value and what is set up with the field. It warns and doesn't block; there is no retired state |
| 213 | Build an automated RBAC matrix test generator that checks every route/action against Admin, Manager, Rep, Partner… | Done (25 Dec 2026, locally tested) | `scripts/access-matrix-smoke.ts`: every route, signed out, counsellor, partner, admin |
| 214 | Add tenant-isolation regression tests for every route family, including list counts, detail fetches, exports,… | Done (25 Dec 2026, locally tested) | Same script: another workspace's admin reads and writes with this workspace's ids; all tables compared before and after |
| 215 | Add sensitive-field masking policy for phone, email, parent details, education data, tax/bank details, payout… | Partly done | Phone masking/hidden numbers, sensitive export fields; education/parent fields n/a yet |
| 216 | Add export/download approval rules for sensitive fields and high-volume exports, with request history, approver… | Partly done | Export requests can need approval (`approveExportRequest`, Security › Export rules); expiry/comments unverified |
| 217 | Add destructive/sensitive action approvals with maker-checker where needed | Partly done | Maker-checker for privileged actions and campaign approvals; payouts/invoices not |
| 218 | Add external-user security model for partner/applicant/public-form contexts, so external users never rely on… | Partly done | Partner access is separate from internal roles; applicants not yet |
| 219 | Add a demo scenario map | Missing | No demo scenario map |
| 220 | Add seeded demo personas | Partly done | Demo seed has personas; not the full list (finance, QA, marketing) |
| 221 | Add realistic data distributions | Partly done | Demo data distributions exist; Demo Tenant needs reseed (0206) |
| 222 | Add demo reset tooling that can rebuild one tenant without corrupting other tenants, preserving selected credentials… | Done | `demo:reset` rebuilds one tenant |
| 223 | Add demo health check that verifies dashboard widgets, reports, exports, views, automations, scoring, worker jobs,… | Missing | No demo health check |
| 224 | Upgrade lead list UX with enterprise advanced filters, saved filter chips, column personalization, inline edit, bulk… | Partly done | *Local, 23 Dec 2026.* Search, filters, sort and page kept in the address; advanced filters, columns, bulk and export; edit in the row only for status |
| 225 | Add lead detail command surface | Partly done | Quick create + feed; command surface = UI-08/UI-09/UI-16 |
| 226 | Add lead lifecycle configuration | Partly done | Lead statuses + duplicate rules + merge/unmerge; transition rules/required fields by status missing |
| 227 | Add lead data quality checks for missing contact fields, invalid phone/email, duplicate contacts, missing… | Partly done | Data-quality reports; no per-record checks |
| 228 | Add lead permission hardening | Partly done | Field permissions, export approval, partner scope; review with #215 |
| 229 | Remove generic pipeline dependency where redundant and standardize on Opportunity Types with type-specific stages,… | Partly done | Opportunity types with stages; `api/pipelines` still exists |
| 230 | Upgrade opportunity list/kanban/table with reliable drag/drop stage changes, pagination, filters, bulk actions,… | Partly done | Kanban, filters, bulk, export; touch/keyboard Kanban = UI-12 |
| 231 | Add opportunity detail enterprise shell | Partly done | Detail shell exists; application/score panels partial |
| 232 | Add stage governance | Built 27 Dec 2026, locally tested | Fields to fill in first, reasons won or lost, days a stage should take; see core-records |
| 233 | Add opportunity tests for type/stage transitions, drag/drop API behavior, permission-scoped stage updates, reporting… | Partly done | Opportunity tests exist; drag/drop and stage-rule tests depend on #232 |
| 234 | Upgrade activities workspace with pagination, calendar/timeline modes, dynamic activity type filters, outcome… | Declined | Activities list with filters; calendar/timeline modes missing Owner, 25 Dec 2026: not needed. |
| 235 | Add activity detail drawer/page with edit history, related lead/opportunity/task/application/case,… | Declined | Activity detail in feed; no edit history drawer Owner, 25 Dec 2026: not needed. |
| 236 | Add configurable activity types/outcomes with required fields, icons, SLA settings, role visibility, channel… | Partly done | Activity types configurable; required fields/SLA per type unverified |
| 237 | Add activity capture quality improvements | Partly done | System vs user activity separated (0206); duplicate prevention unverified |
| 238 | Add a distinct approval-task type and checklist-style sub-task completion as its own generic multi-item concept… | Partly done | Task checklists (`api/tasks/[id]/checklist`), dependencies, queues; no approval-task type |
| 239 | Add a dedicated task-productivity report | Done | *Local, 23 Dec 2026.* Task productivity report |
| 240 | Complete dynamic dropdowns from CRM/catalog values, multi-select picklists, calculations, validations, hidden… | Partly done | Conditional rules + resume real; dynamic CRM dropdowns, calculations, prefill = MH-6 |
| 241 | Add the remaining form analytics sub-items not covered by the now-real "Form Drop-off Analytics" report | Partly done | *Local, 23 Dec 2026.* Form results with source, device and page; the exact question where people leave isn't recorded |
| 242 | Add form governance | Partly done | Versions, honeypot, rate limit; consent capture + webhook security open (MH-6, B4-4) |
| 243 | Upgrade campaign UX from basic composer to enterprise campaign center with audience preview, suppression… | Done | Communications P3 campaigns: audience preview, suppression, approvals, throttling, split tests |
| 244 | Add provider configuration depth for Email/WhatsApp/SMS | Partly done | Email depth done (SES domains, senders, health); WhatsApp/SMS DLT = MH-1/MH-2 |
| 245 | Add communication consent/fatigue controls everywhere messages can be sent, including automation nodes, campaigns,… | Partly done | Frequency limits + fatigue caps on Communications; telephony/automation-node coverage unverified |
| 246 | Add content governance | Partly done | Template folders, approval, versions, token checks; localisation and spam score missing |
| 247 | Add campaign operations safety | Done | Campaign preflight, suppression/quiet-hour preview, credit estimate (Communications P3) |
| 248 | Add campaign postmortem analytics | Partly done | *Local, 23 Dec 2026.* Opportunities reached by campaigns; applications missing |
| 249 | Upgrade gamification from rule list to advanced program designer | Partly done | Rules, badges, leaderboard; seasons/missions/streaks missing |
| 250 | Add dynamic dropdown-backed rule builder for all gamification conditions and reward values, including users, teams,… | Partly done | Rule builder exists; dynamic dropdowns for every condition unverified |
| 251 | Add gamification analytics | Done | *Local, 23 Dec 2026.* Points and rewards report |
| 252 | Add gamification governance | Missing | No gamification governance |
| 253 | Add team and partner-org competition modes with fair normalization by headcount, active days, eligible record… | Missing | No team/partner-org competition modes |
| 254 | Upgrade payout configuration with rule simulation, partner org aggregation preview, tiered commissions, clawbacks,… | Partly done | Commission rules, payout cycles, hold/release, disputes; simulation and clawbacks missing |
| 255 | Add dynamic dropdown-backed commission/payout condition builder for all applicable… | Partly done | Commission condition builder exists; full field coverage unverified |
| 256 | Add payout reliability | Partly done | Transition routes exist; locked-cycle protection and idempotency unverified (#23) |
| 257 | Add commission rule governance | Partly done | Rule priority/effective dates in `commission.ts`; draft/publish, simulation, approval missing |
| 258 | Add payout dispute and exception analytics | Done | *Local, 23 Dec 2026.* Payout disputes report; no split by reason (free text) |
| 259 | Replace broad settings pages with module-specific settings workspaces, searchable admin sections, setup checklists,… | Partly done | Settings grouped by area with search; per-module set-up checklists and change audit partial |
| 260 | Add admin health panels for modules, connectors, workers, migrations, seed/demo state, storage, Redis, Postgres, ML… | Partly done | Module health, Jobs, Schema status, Integrations health; not one admin panel |
| 261 | Add platform-admin tenant lifecycle improvements | Partly done | Wizard + modules, suspend, impersonation review, usage; off-boarding missing (BE-26/PA-2) |
| 262 | Add settings change management | Missing | No draft/approve/schedule for settings changes |
| 263 | Add settings search and dependency map so admins can find which setting controls a field/action/report/automation… | Partly done | Settings search done; since 27 Dec 2026 (locally tested) the delete window of a setting names what uses it. No page with the whole map |
| 264 | Add tenant readiness scoring | Partly done | Onboarding readiness check; no scored readiness |
| 265 | Add full API action verification for GET/POST/PATCH/DELETE across every route family, including negative… | Partly done | Many route tests; not every family |
| 266 | Move all expensive actions to workers | Done | Exports, report rollups, campaign sends, automation due/wait, imports run in workers |
| 267 | Add performance audits for N+1 queries, missing pagination, missing indexes, overfetching, client-side heavy joins,… | Partly done | UI-22 / phase F |
| 268 | Add reliability safeguards | Partly done | Idempotency keys, leases, dead letters in key paths; not uniform |
| 269 | Add API contract documentation generated from route metadata | Built 27 Dec 2026 (local) | Help page and `/api/v1/openapi.json` from the schemas ([integrations-api](modules/integrations-api.md)) |
| 270 | Add worker request-history model for long-running user-visible actions | Partly done | Export jobs, import jobs, transfer recovery; no unified request history |
| 271 | Add production performance budgets | Missing | No performance budgets (UI-22) |
| 272 | Add resilience tests for Postgres unavailable, Redis unavailable, ML service unavailable, provider connector… | Partly done | Communications service has DB/certificate outage holds (22 Dec); CRM-wide resilience tests missing |
| 273 | Add a unified import center with templates, validation staging, duplicate strategy, approval, worker processing,… | Partly done | Import wizard (Piece 4); approval and rollback open (#33) |
| 274 | Add a unified export framework available from each module's current list/view/filter context, with selected rows vs… | Done | Queue export button on lists; selected vs filtered rows |
| 275 | Add data correction tools | Built locally (25 Dec 2026) | Merge/unmerge, reassignment, and bulk field update with preview and undo (leads and opportunities; `scripts/bulk-field-update-smoke.ts`) |
| 276 | Add data lineage visibility | Partly done | Record history API (`api/governance/history`), feed sources; no lineage view |
| 277 | Add data operation tests for large imports, large exports, selected vs filtered counts, tenant timezone/currency… | Partly done | Import/export tests exist; large-volume tests missing |
| 278 | Add connector readiness checklist for SMTP, WhatsApp, SMS, telephony, storage, ML service, webhooks, and future… | Partly done | Integrations health section, Email setup strip; no checklist for every connector |
| 279 | Add connector test consoles with safe sample payloads, secret redaction, response diagnostics, last successful… | Partly done | Phone-system test tab, webhook sample payloads, marketplace diagnostics |
| 280 | Add connector-specific monitoring alerts for expired credentials, webhook signature failures, provider rate limits,… | Partly done | Communications health/reputation alerts, platform alert outbox; telephony credential-expiry alerts missing |
| 281 | Add sandbox/live mode separation for every external provider, including separate credentials, test sends, fake… | Missing | No sandbox/live mode (H3/PA-7) |
| 282 | Add external event idempotency and replay tooling | Partly done | Marketplace replay, dead letters, idempotency keys; no general replay tool |

## Automations

| # | Item (shortened) | Verdict | Evidence / what is left |
|---|---|---|---|
| 283 | Upgrade automation builder into a polished context-aware visual builder | Partly done | Automation v2 builder with versions/test/publish; runtime certification of five steps (U01) open |
| 284 | Add enterprise execution controls | Partly done | Enrolment jobs, versions, idempotency; sub-automations and re-enrolment rules missing |
| 285 | Add condition/value selector consistency | Done | *Local, 23 Dec 2026.* Every builder uses the workspace's own statuses (UX-46) |
| 286 | Add automation performance analytics | Done | Automation performance report + executions view |
| 287 | Add automation safety | Partly done | Module guards, permissions, test run (`automation-v2/[id]/test`); destructive-action approval missing |

## Reporting, Dashboards, and Governance

| # | Item (shortened) | Verdict | Evidence / what is left |
|---|---|---|---|
| 288 | Upgrade custom report builder UI for complex joins, view/report sources, grouping, summaries, formulas, charts,… | Done | *Local, 23 Dec 2026.* Related records, drill-down, preview and versions in the report builder |
| 289 | Add dashboard builder depth | Done | *Local, 23 Dec 2026.* Dashboard filters for dates, person and team, and a starting filter set by an admin |
| 290 | Add inbuilt report discoverability in UI | Done | *Local, 23 Dec 2026.* Favourites that follow the person, preview, and reports by role |
| 291 | Add report reliability checks | Done | *Local, 23 Dec 2026.* 15-second limit, time of the result shown |
| 292 | Add metric definition governance | Done | *Local, 23 Dec 2026.* Earlier calculations kept and can be used again (0210) |
| 293 | Add report testing fixtures for every inbuilt report and all critical demo reports, including empty ranges, partial… | Done | *Local, 23 Dec 2026.* Every inbuilt report checked, also on empty ranges (`scripts/inbuilt-reports-smoke.ts`) |
| 294 | Add dashboard performance safeguards | Done | *Local, 23 Dec 2026.* Widget limits with a note on the widget |

## Navigation, UI, and Design Quality

| # | Item (shortened) | Verdict | Evidence / what is left |
|---|---|---|---|
| 295 | Do a full UI pass for clutter, long-scroll pages, nested cards, inconsistent borders, mobile overflow, button/icon… | Partly done | *Local, 23 Dec 2026.* Review of 23 Dec built; the rest is listed per package in ui-design-system.md |
| 296 | Ensure every visible lookup value renders a friendly name instead of a raw id across tables, cards, exports,… | Partly done | *Local, 23 Dec 2026.* Names instead of ids and codes on all pages checked, except one template purpose (UI-21) |
| 297 | Standardize date/time and currency display from tenant settings across UI and exports, including tenant timezone… | Partly done | *Local, 27 Dec 2026.* Currency and time zone done. Left: automation and assignment conditions "before"/"after" a day compare with midnight UTC, not the workspace's midnight |
| 298 | Add no-polling realtime UX where required | Partly done | Notifications over SSE; job/export status still polls |
| 299 | Add cross-app design QA checklist | Partly done | UI-24 acceptance |
| 300 | Add mobile-first acceptance for every module page | Partly done | *Local, 23 Dec 2026.* All workspace pages checked at 390 px; leftovers in UI-06 and UI-12 |
| 301 | Add accessibility acceptance | Partly done | *Local, 23 Dec 2026.* Skip link and names on controls done; arrow keys, announcements and mouse-only moves left (UI-11) |
