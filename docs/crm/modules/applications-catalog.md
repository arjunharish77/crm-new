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

## Owner decisions

- Sep 2026 (audit Q3, 8 Sep): the full admissions pipeline (inquiry → programme/intake → application → documents → payment → approval → enrolment) and partner payouts were then "launch-ready" requirements — **superseded 3 Dec 2026 by decision 4**: aggregators/ed-tech first; the admissions suite (phase E) after launch. WP13 admissions foundation "deliberately deferred by user choice".
- Phase A decision 29: catalogue editing admins only.
- Round 2 Q12 (4 Oct 2026): G1 fees, payments (Razorpay, Cashfree, PayU, Stripe, Juspay — one adapter each, workspace connects its own account, signed webhook updates the fee milestone) and offers; G5 applicant uploads — in scope (not built).

## Done

| Item | Status | Release |
|---|---|---|
| **"Create application" everywhere (27 Dec 2026):** the page's button, the window and the lead and opportunity pages used three names | implemented locally | not committed |
| Module 12 phases 1–6 (catalog schema 0100–0101, eligibility gate 0115) | deployed | Sep–Oct 2026 |
| Contextual Start application / Create case; application back-links and contact actions; application mobile cards | deployed | `c606f5e` |
| Applications page click-to-call (Yes/No, "Hidden", no tel:/WhatsApp; plain text when telephony is off) | production accepted (`05c5c97`, 22 Dec) | owner browser checks passed 22 Dec |
| **Applications through AI apps (27 Dec 2026):** list, open, create, move a stage; [mcp.md, version 2](mcp.md#version-2-27-dec-2026) | locally tested | not released |

## Pending

- **Admissions suite (phase E, after launch):** MH-4 applicant portal (OTP sign-in, programme/campus/intake choice, save-and-resume, document upload, status, fees, offer letters, parent co-access); MH-5 fee payments and milestones (Razorpay first, payment links, signed webhooks, receipts, fee triggers, collection report); MH-7 lifecycle wiring (convert lead to application, application triggers/actions in automations, admissions funnel reports by intake/programme/source/counsellor, document pendency, fee collection, yield); MH-14 offer letters with e-sign; MH-12 counselling workspace basics (audit §7.1–§7.2).
- G5 applicant uploads via secure per-item links; reminders to applicants (round-2 §7.7).
- Stage prerequisites: activity/task prerequisites, fee/payment gates, approval gates, operational SLA processing, next-stage suggestions (phase 2 remaining work).
- Document workflow: dedicated upload/review permissions, **real malware scanning/quarantine** (placeholder today), version-history UI, retention/orphan reconciliation (phase 3–4 remaining).
- Eligibility: location, nationality, work experience, document/course prerequisites, custom-field conditions, alternative rule groups; historical eligibility snapshots; serialising catalogue rule edits with transitions (phases 5–6 remaining).
- Application record sharing not implemented (phase 1).
- UI-08 Applications tab on leads and opportunities: locally tested, browser checked, 23 Dec 2026. The list keeps search and page on Back (UI-04, 23 Dec 2026, local). Open: full role/state/document journey verification (UI-15).
- The top search finds applications by number and by the names on them, for applications the person can open (UX-13, UI-07; locally tested, 23 Dec 2026).
- Old checklist (verified 22 Dec 2026): Module 12 — 8 partly done, 6 missing (offers, fee milestones, application triggers/actions/reports, import/export); Module 14 Counselling — not built (4 partial bases) — verdicts in [../LEGACY_GAP_CHECKLIST_OPEN.md](../LEGACY_GAP_CHECKLIST_OPEN.md), gaps in [BACKLOG](../BACKLOG.md#leadsquared-checklist-gaps-verified-22-dec-2026).

## Known issues / risks

- Uploaded documents are not malware-scanned.
- Six application smokes need a lead owned by `admintest@test.com` in CI-like data (fixed 13 Dec).

## Where the code is

`src/lib/repositories/{applications,catalog}-postgres.ts`, `src/lib/server/application-http.ts`, `src/app/dashboard/applications/`, `src/components/{applications,catalog}/`. Migrations 0100–0101, 0115 and the application phase migrations around them. Smokes `scripts/application-*-smoke.ts`, browser `scripts/ui-application*-smoke.cjs`.

## Older sources

`30_APPLICATIONS_PHASE_ONE.md` … `35_APPLICATION_ELIGIBILITY_STAGE_GATES.md`, `25_AUDIT_REMEDIATION_PLAN.md` (WP13), `UI_UX_ROUND_2_PLAN.md` §7.7, `PRODUCT_READINESS_AUDIT.md` §7, `PLATFORM_ADMIN_MODULE_REVIEW.md`, `LEADSQUARED_GAP_CHECKLIST.md` (Modules 12, 14).
