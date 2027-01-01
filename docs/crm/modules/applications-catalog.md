# Applications and product catalogue

Universities/institutions, programmes, courses, intakes, application stages and checklists (Module 12, "Product Catalog and Enrollment/Application Management"), document uploads and reviews, reminders, eligibility rules and stage gates. Module key PRODUCT_CATALOG.

## What it is

Sales › Applications: searchable, paginated application list; create from a lead (active university/programme and an open stage of that programme required; course, intake and a linked opportunity optional); application numbers from a tenant-wide counter; detail page with stage history, document checklist, eligibility summary and contact actions (click-to-call, deployed in `05c5c97` 22 Dec). Catalogue (`catalog-postgres.ts`): universities, programmes, courses, stages, checklists, eligibility rules. Start application / Create case from lead and opportunity menus with contextual defaults (P-block).

## How it works

- **Phase 1 (15 Sep 2026):** application create with numbering rules (locked counter, collision skip), OWN/TEAM/ALL visibility through lead scope; partners denied.
- **Phase 2:** read-only checklist from programme requirements (required/optional; missing, pending, verified, rejected, expired; reviewer); guarded stage transitions.
- **Phase 3:** private document uploads and reviews (FileObject + ApplicationDocument + audit in one transaction; replacement keeps the previous version; ambiguous failures keep the file for reconciliation).
- **Phase 4:** opt-in daily document reminders for the application owner only (first check 24 h after enabling; one bell summary).
- **Phase 5:** explainable eligibility checks from saved applicant facts (qualifying level, marks %, entrance exams, completeness, reviewer notes); outcomes Met / Not met / More information needed / Manual review / No rules (no rules never passes).
- **Phase 6 (28 Sep 2026):** stages can require eligibility "Met" before entry (migration 0115); guarded stages excluded from initial creation; retries don't duplicate history.
- Enrollment schema tables (offers, fees, decisions, enrolment; 0101) exist but are unused (G1).

- **Portals** ([portals](portals.md), 30 Dec 2026, local): an application from a portal is made when the student starts it, and its page links to what they sent. A file sent on the portal joins the checklist paper of the same name, also one that was added to the checklist later. Accepting or sending back a file works from both sides.

## Owner decisions

- Sep 2026 (audit Q3, 8 Sep): the full admissions pipeline (inquiry → programme/intake → application → documents → payment → approval → enrolment) and partner payouts were then "launch-ready" requirements — **superseded 3 Dec 2026 by decision 4**: aggregators/ed-tech first; the admissions suite (phase E) after launch. WP13 admissions foundation "deliberately deferred by user choice".
- Phase A decision 29: catalogue editing admins only.
- Round 2 Q12 (4 Oct 2026): G1 fees, payments (Razorpay, Cashfree, PayU, Stripe, Juspay — one adapter each, workspace connects its own account, signed webhook updates the fee milestone) and offers; G5 applicant uploads — in scope (not built).

## Done

| Item | Status | Release |
|---|---|---|
| **Filters and owner (27 Dec 2026):** the list filters by open/closed, documents needed, to review or complete, stage (by name, over all programmes), programme and owner ("Mine", "No owner"); columns Documents and Owner; the export follows the filters (`src/lib/application-list.ts`, shared by the page, the API and the file). "Change owner" on the application page (`PUT /api/applications/[id]/owner`, `changeApplicationOwner`): people who manage applications, only to somebody who can open them, with audit and a notification. Views can filter applications by open, won or closed, documents left and documents to review. `scripts/application-workflow-smoke.ts`, `tests/application-list-filters.test.ts` | deployed 28 Dec 2026 | `sha-2a316c8` |
| **Change many applications at once (27 Dec 2026):** tick rows, or all that match the filters (up to 2,000), then "Change stage" (stage by name; reason needed) or "Change owner" (manage right). Each one goes through the same rules, history, audit and automations as a single change; what is refused is listed with its reason; the new owner gets one notification per 50. `changeApplications`, `/api/applications/{bulk,ids}` | deployed 28 Dec 2026 | `sha-2a316c8` |
| **Reach the applicant from the application (#52, 27 Dec 2026):** Email and WhatsApp beside Call, and a tab “Applicant's activity” with the lead's own timeline (`RecordActivityFeed`, the lead's rights and hidden fields hold); only for people who can open the lead. Looked at on a laptop, in dark mode and on a phone | deployed 28 Dec 2026 | `sha-2a316c8` |
| **Import applications from a CSV file (#58, 27 Dec 2026):** for admins; each row is found by phone or email, checked and shown before anything is saved; old numbers, stages and dates can be kept; at most 2,000 rows; no automations or notifications; an import of the last 30 days can be undone (applications nobody worked on are deleted). When an imported number has the form of a numbering rule, new numbers go on after the highest one. Stage guards (documents, eligibility) are not checked, on purpose: these are applications that already happened. `src/lib/application-import.ts`, `src/lib/server/application-import.ts`, `scripts/application-import-smoke.ts` (53 checks). Refused rows are named by their real row in the file, blank rows counted (targets import too) | deployed 28 Dec 2026 | `sha-2a316c8` |
| **Applications start automations (27 Dec 2026)** — [automations](automations.md) | deployed 28 Dec 2026 | `sha-2a316c8` |
| **An applicant whose lead somebody can't open isn't named (27 Dec 2026)** — [access-permissions](access-permissions.md) | deployed 28 Dec 2026 | `sha-2a316c8` |
| **"Create application" everywhere (27 Dec 2026):** the page's button, the window and the lead and opportunity pages used three names | deployed 28 Dec 2026 (`sha-2a316c8`) | — |
| Module 12 phases 1–6 (catalog schema 0100–0101, eligibility gate 0115) | deployed | Sep–Oct 2026 |
| Contextual Start application / Create case; application back-links and contact actions; application mobile cards | deployed | `c606f5e` |
| Applications page click-to-call (Yes/No, "Hidden", no tel:/WhatsApp; plain text when telephony is off) | production accepted (`05c5c97`, 22 Dec) | owner browser checks passed 22 Dec |
| **Applications through AI apps (27 Dec 2026):** list, open, create, move a stage; [mcp.md, version 2](mcp.md#version-2-27-dec-2026) | deployed 27 Dec 2026 | `sha-fa03a99` |
- **Own fields for applications (30 Dec 2026, implemented locally, migration 0223)** — [plan](../APPLICATION_FIELDS_PLAN.md). Set up in Settings › Objects & fields › Applications, or in a program's tab "Fields" for that program only. Shown in the card "Details", the create, stage, bulk and import windows, columns, filters and export; permission templates have the entry "Application (every program)"; a stage can ask for fields ("Fields that must be filled in before entry"). Code: `src/lib/server/application-fields.ts`, `src/lib/application-access.ts`, `src/components/applications/application-field-inputs.tsx`; check: `scripts/application-fields-smoke.ts`. "Required" holds only in the CRM's own windows.

## Pending
- **Student portals: planned (29 Dec 2026), not started.** Requirements, research and proposed order in [PORTALS_PLAN](../PORTALS_PLAN.md); it covers MH-4, MH-5 and G5 below. Fees are no longer parked, offer letters are.
- **Admissions suite (phase E, after launch):** MH-4 applicant portal (OTP sign-in, programme/campus/intake choice, save-and-resume, document upload, status, fees, offer letters, parent co-access); MH-5 fee payments and milestones (Razorpay first, payment links, signed webhooks, receipts, fee triggers, collection report); MH-7 lifecycle wiring (convert lead to application, application triggers/actions in automations, admissions funnel reports by intake/programme/source/counsellor, document pendency, fee collection, yield); MH-14 offer letters with e-sign; MH-12 counselling workspace basics (audit §7.1–§7.2).
- G5 applicant uploads via secure per-item links; reminders to applicants (round-2 §7.7).
- Stage prerequisites: activity/task prerequisites, fee/payment gates, approval gates, operational SLA processing, next-stage suggestions (phase 2 remaining work).
- Document workflow: dedicated upload/review permissions, **real malware scanning/quarantine** (placeholder today), version-history UI, retention/orphan reconciliation (phase 3–4 remaining).
- Eligibility: location, nationality, work experience, document/course prerequisites, custom-field conditions, alternative rule groups; historical eligibility snapshots; serialising catalogue rule edits with transitions (phases 5–6 remaining).
- Application record sharing not implemented (phase 1).
- UI-08 Applications tab on leads and opportunities: locally tested, browser checked, 23 Dec 2026. The list keeps search and page on Back (UI-04, 23 Dec 2026, local). Open: full role/state/document journey verification (UI-15).
- The top search finds applications by number and by the names on them, for applications the person can open (UX-13, UI-07; locally tested, 23 Dec 2026).
- Old checklist (verified 22 Dec 2026): Module 12 — 8 partly done, 5 missing (offers, fee milestones, application reports; import built 27 Dec 2026, export before; triggers and the stage step in automations built 27 Dec 2026, locally tested, [automations](automations.md)); Module 14 Counselling — not built (4 partial bases) — verdicts in [../LEGACY_GAP_CHECKLIST_OPEN.md](../LEGACY_GAP_CHECKLIST_OPEN.md), gaps in [BACKLOG](../BACKLOG.md#leadsquared-checklist-gaps-verified-22-dec-2026).

## Known issues / risks

- Uploaded documents are not malware-scanned.
- Six application smokes need a lead owned by `admintest@test.com` in CI-like data (fixed 13 Dec).

## Where the code is

`src/lib/repositories/{applications,catalog}-postgres.ts`, `src/lib/server/application-http.ts`, `src/app/dashboard/applications/`, `src/components/{applications,catalog}/`. Migrations 0100–0101, 0115 and the application phase migrations around them. Smokes `scripts/application-*-smoke.ts`, browser `scripts/ui-application*-smoke.cjs`.

## Older sources

`30_APPLICATIONS_PHASE_ONE.md` … `35_APPLICATION_ELIGIBILITY_STAGE_GATES.md`, `25_AUDIT_REMEDIATION_PLAN.md` (WP13), `UI_UX_ROUND_2_PLAN.md` §7.7, `PRODUCT_READINESS_AUDIT.md` §7, `PLATFORM_ADMIN_MODULE_REVIEW.md`, `LEADSQUARED_GAP_CHECKLIST.md` (Modules 12, 14).
