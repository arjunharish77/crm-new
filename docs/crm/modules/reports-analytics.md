# Reports and analytics

## What it is

About 50 inbuilt reports (`inbuilt-reports.ts`), a custom report builder with drafts, a report library → viewer → builder structure, dashboards with tabs and a "My day" default, scheduled report deliveries (PDF/CSV, through the worker), report sharing (Everyone / Only me and admins), rollups, a standard filter bar, Voice Bot Performance, the **Email** dataset family (messages, delivery, credits, suppressions) and Communications campaign analytics (summary, runs, variants, links, credits, attributed conversions). Modules REPORTS, ANALYTICS, DASHBOARD.

## How it works

- **Record access everywhere** (wave 3, `report-scope.ts`): reports and widgets count every record the viewer may see (tenant, own/team/all, shares, merged records), computed in SQL (no capped in-memory reads); workspace-level series (payouts, marketing) only for all-access viewers.
- **Filter bar** for standard reports: dates (last 7/30/90, this/last month, this year, all time, custom), owner ("Everyone I can see", "My records", a person) and team; opens on everyone visible for the last 30 days, remembered per report and person, kept in the URL; saved default views applied.
- Days are the workspace's calendar days (anomaly, forecast, trend widgets bucketed in the workspace time zone). Won/lost deals count by `Opportunity.closedAt` (0138).
- Report PDFs and invoice PDFs load `@react-pdf/renderer` through a lazy native `import()` so worker exports work under tsx.
- Communications analytics: hourly/daily rollups by send time, nightly reconciliation (R1 fix: an hour recomputes every tenant-local day it overlaps), raw events 90 days, audited and rate-limited CSV.

## Owner decisions

- Wave 3 (26 Oct 2026): **reports follow record access everywhere**; filter bar defaults as above, remembered and in the URL, saved defaults applied; **won/lost deals count by actual close date**; task/case field permissions moved to wave 4.
- Round 1 (3 Oct 2026): report sharing (Everyone / Only me and admins); drafts for the report builder and dashboard edit mode; Reports = Library → Viewer → Builder (decision 30); "My day" dashboard (decision 18).
- Phase A decision 26: export approvals apply to scheduled report deliveries.
- P3-Q15: attribution = last eligible click within 7 days, "attributed, not caused"; opens labelled estimates.

## Done

| Item | Status | Release |
|---|---|---|
| Reporting rollups and schedules (0008, 0009), advanced reports, dashboard tabs/drafts (0133, 0134), report sharing (0131) | deployed | Jul–Oct 2026 |
| Wave 3: B1 report scope in SQL, B19 workspace days, C9 filter bar, record-access decision, `closedAt` (0138) | deployed | 28 Oct 2026 |
| Worker PDF fix | deployed | `c606f5e` |
| Email datasets, Email setup/health (WP-M), campaign analytics + attribution (WP-3L, 0199) | deployed | `sha-7eafaae` |

## Pending

- UI-18: several report subsections still use hand-built tables, independently managed library state and mixed currency/copy; retained library state; chart alternatives (R2-U20, R2-U12, UX-49) (UI review).
- B05 record attribution touch exposure in the UI (parity).
- Scheduled email reports not wired into `report-schedules-postgres.ts` (WP-M).
- Piece 3 Batch D CA-19/RE-04: KPI tiles and a delivered-per-day chart on the campaign Analytics tab and Communications › Reports (`comm_campaign_overview`, `comm_campaign_daily`) — production accepted (`05c5c97`, 22 Dec); browser check owed.
- BE-7 an "all time" report on a 500K-lead workspace can exhaust memory — wave 3 moved widgets to SQL; per-record reports still need a check at scale (audit §4.1; phase C scale item).
- Phase A messaging minor M-3: reports still offer and group by "Score band" while model scoring is off (unverified).
- H5 unused `ReportDefinition` table (remove or document) (round-2 §7.7).
- MH-19 targets, quotas and forecasting (phase G); admissions funnel reports (MH-7, phase E).
- Old checklist (verified 22 Dec 2026): all 7 reporting items partly done — joins/drill-down, dashboard-level filters, gallery favourites/preview, formula versioning, per-widget budgets left — verdicts in [../LEGACY_GAP_CHECKLIST_OPEN.md](../LEGACY_GAP_CHECKLIST_OPEN.md), gaps in [BACKLOG](../BACKLOG.md#leadsquared-checklist-gaps-verified-22-dec-2026).

## Known issues / risks

- Cases and telephony series follow their own module scopes; check before comparing numbers across modules.

## Where the code is

`src/lib/server/{inbuilt-reports,report-scope,report-rollups,report-schedules,reporting-query,report-annotations,report-pdf,comm-email-reports,comm-analytics-*}.ts`, `src/lib/repositories/{reports-dashboards,report-rollups,report-schedules,dashboard-tabs}-postgres.ts`, `src/app/dashboard/reports/`, `src/app/dashboard/communications/reports/`, `src/components/dashboard/`. Smoke `scripts/report-scope-smoke.ts`.

## Older sources

`07_REPORTING_DASHBOARDS_PRD.md`, `UI_UX_ROUND_2_PLAN.md` §8.4–§8.5, `UI_UX_IMPROVEMENT_PLAN.md`, `25_AUDIT_REMEDIATION_PLAN.md` (WP09, F11), `communications-p2/reports/WP-M-REPORT.md`, `communications-p3/reports/WP-3L-REPORT.md`, `crm-audit-bundle-new/CAPACITY_REQUIREMENTS.md`.
