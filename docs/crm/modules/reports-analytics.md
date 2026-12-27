# Reports and analytics

## What it is

About 50 inbuilt reports (`inbuilt-reports.ts`), a custom report builder with drafts, a report library → viewer → builder structure, dashboards with tabs and a "My day" default, scheduled report deliveries (PDF/CSV, through the worker), report sharing (Everyone / Only me and admins), rollups, a standard filter bar, Voice Bot Performance, the **Email** dataset family (messages, delivery, credits, suppressions), seven **WhatsApp** reports (below) and Communications campaign analytics (summary, runs, variants, links, credits, attributed conversions). Modules REPORTS, ANALYTICS, DASHBOARD.

## How it works

- **Record access everywhere** (wave 3, `report-scope.ts`): reports and widgets count every record the viewer may see (tenant, own/team/all, shares, merged records), computed in SQL (no capped in-memory reads); workspace-level series (payouts, marketing) only for all-access viewers.
- **Filter bar** for standard reports: dates (last 7/30/90, this/last month, this year, all time, custom), owner ("Everyone I can see", "My records", a person) and team; opens on everyone visible for the last 30 days, remembered per report and person, kept in the URL; saved default views applied.
- **Drill-down opens in a window (owner, 23 Dec 2026, built locally).** Every number that leads to records opens one shared window over the page (`src/lib/drilldown.ts`, `src/components/reports/drilldown.tsx`, `drilldown-dialog.tsx`). Deeper steps stay in the same window with Back; a single record opens in a new tab; Cmd/Ctrl-click still opens the full page. The window has Export, unless the template's Export is off for leads.
- Days are the workspace's calendar days (anomaly, forecast, trend widgets bucketed in the workspace time zone). Won/lost deals count by `Opportunity.closedAt` (0138).
- Report PDFs and invoice PDFs load `@react-pdf/renderer` through a lazy native `import()` so worker exports work under tsx.
- Communications analytics: hourly/daily rollups by send time, nightly reconciliation (R1 fix: an hour recomputes every tenant-local day it overlaps), raw events 90 days, audited and rate-limited CSV.

## Owner decisions

- **23 Dec 2026 (review Q2): first response = the first outgoing call, email, WhatsApp or meeting by a person, in working hours.** Unanswered call attempts count; automatic emails and voice-bot calls don't. Implemented locally.
- **23 Dec 2026: when a first response is late: each workspace sets its own limit, starting at 2 working hours** (replaces the fixed 24 hours). Kept in `TenantConfig.featureFlags`, no migration. Teams with no working hours are measured in clock hours, and the report says so. Locally tested.
- **23 Dec 2026: the workspace has its own working hours, used only by reports** (locally tested; the owner sets them in the app after release, at Settings › Lead statuses › "Report limits and working hours"). Order: the person's team hours, else the workspace hours, else clock hours. They never affect lead assignment; team hours do, because assignment rules skip a team's members outside them. Kept in `TenantConfig.featureFlags`, no migration.
- **23 Dec 2026: a scheduled report covers the period that matches how often it is sent** (locally tested): daily = the day before, weekly = the last 7 days, monthly = the previous calendar month, in workspace days. The email names the dates, and a link opens the report on them. A retry keeps the dates of the run that failed. Saved reports keep their own filters; reports with no date choice on screen are unchanged. Which reports have dates: `src/lib/report-filter-support.ts`.
- **23 Dec 2026: when the person who set up a schedule is deactivated or removed, their schedules are paused, the admins are notified, and an admin can hand each one to someone else or leave it off** (locally tested). The report then uses the new person's access. Built: the pause runs before each send (`src/lib/server/report-schedule-owners.ts`), and nothing is sent or retried for an inactive owner; "Needs a new owner" on Reports › Schedules, admins only, where the leaver's own login address is taken off the list; a report the new person can't open is refused. No migration. Schedules stay paused if the person is made active again; they or an admin switch them on.
- **23 Dec 2026: a scheduled report sent as a file goes only to the person who set it up, for every report (owner: A)** (locally tested, browser checked). A file holds what that person can see; everyone else gets a link, which opens with their own access, or sets up their own schedule. Creating, changing or handing over a schedule that breaks this is refused (`assertScheduleRecipients` in `src/lib/server/reports/calls/email.ts`). Older schedules that break it are paused at their next run, nothing is sent, and their owner is notified once; "Send as a link" on Reports › Schedules fixes them in one click. No migration. People outside the CRM can't open a link.
- **23 Dec 2026 (review Q4): fixed split of who sees which report.** (1) Counsellors: funnel, activity and calls, own performance, first response, tasks and cases, only for records they can open. (2) Managers (roles that see team or all records): the same for their team, plus lead sources, period comparison, assignment fairness, data quality and forecast. (3) Admins and roles with Payouts access: commission and payouts. (4) Admins and roles that see all records: ROI and the executive scorecard. Enforced on the server as well as in the library, widgets, exports and schedules. Locally tested; checked on every report address as admin, manager, counsellor and partner login.
- **23 Dec 2026: the Admissions funnel is open to everyone with access to Applications, for the applications they can open (owner: A)** (locally tested). Counsellors see their own, managers also their people's. Partner logins and people without Applications access still can't open it.
- **23 Dec 2026: Partner performance stays with admins and roles that see all records (owner: A)**; commission in it needs Payouts access. As built, no change.
- **23 Dec 2026: Opportunities reached by campaigns: each workspace sets how many days before an opportunity was created a campaign message still counts, 1 to 365, starting at 90 (owner: C)** (locally tested, browser checked). Settings › Lead statuses › "Report limits and working hours" (`campaignDays`, kept with the other limits; no migration); shown only when the workspace has the report. Messages sent after the opportunity was created count until it closes. The report states the days in use.
- **23 Dec 2026: forms save the kind of device and the page people came from (owner: A)** (locally tested, browser checked). Kept: phone, tablet or computer, and the website and page without anything after "?". Not kept: the browser's full description, the IP address, or a path that may identify someone (then only the website). Only for forms sent from their public page, from the release on; code: `src/lib/forms/submission-visit.ts`, in the existing columns `userAgent` and `referrer`, no migration. Form results shows both. Browsers often pass on only the website; the current embed code also passes on the page.
- **23 Dec 2026: three report extras (owner: C, all three)** (locally tested, browser checked):
  - **Starred reports follow the person to every device.** Kept in `User.preferences.favouriteReports` (`src/lib/server/report-favourites.ts`, `/api/reports/favourites`); view-only roles can star too. Stars on saved reports that a browser kept before move over the first time its owner opens Reports or search. Stars on leads, tasks, views and campaigns stay in the browser.
  - **An admin can set the filter dashboards start with**, in Customize: dates, and everyone or "My records". One person or one team can't be the start for everyone, because whoever can't see their records would open an empty dashboard. A person's own choice wins; "Back to the starting filter" undoes it. Kept in `TenantConfig.featureFlags.dashboardFilter`, admin only, in the audit log.
  - **A metric's earlier calculations have their own table**, `MetricVersion` (migration 0210), saved together with the change; the audit log still records it. Calculated metrics have no edit screen, so they have no history list.
- **Q4 also covers custom reports and metrics (built locally, 23 Dec 2026):** commission and payout fields need Payouts access there too; before, any role that sees all records could read them. Partner logins still read only their own rows. Saved custom reports with these fields now refuse people without that access.
- **23 Dec 2026 (scope):** finish everything pending in this file and every reports and analytics item in the other docs, together with R1–R22.

- Wave 3 (26 Oct 2026): **reports follow record access everywhere**; filter bar defaults as above, remembered and in the URL, saved defaults applied; **won/lost deals count by actual close date**; task/case field permissions moved to wave 4.
- Round 1 (3 Oct 2026): report sharing (Everyone / Only me and admins); drafts for the report builder and dashboard edit mode; Reports = Library → Viewer → Builder (decision 30); "My day" dashboard (decision 18).
- Phase A decision 26: export approvals apply to scheduled report deliveries.
- **Approving a scheduled file approves its schedule (owner decision 24 Dec 2026, "B"; built locally):** a scheduled file with sensitive columns waits ("Waiting for approval") and the admins are told once. When one of them approves it in Approvals, that file is emailed and later runs go out without asking, until someone changes the report or the schedule: the saved report's published content, the format, the recipient, the frequency or day, or the owner. Another time of day or a new name changes nothing. A column marked sensitive later is asked about again. A run that comes due while an earlier one still waits replaces its ask. A rejection pauses the schedule and tells its owner; switching it on asks again. A file changed or paused after it asked can't be approved. The approval is kept on the schedule (`ReportSchedule.fileApproval`, migration 0210), never on the export request, whose data comes from the browser. Code: `src/lib/server/report-schedule-approvals.ts`, `sendApprovedReportFiles`. **Taking an approval back (25 Dec 2026, locally tested):** admins see "Approved files with sensitive columns" on the schedules page, with "Take back". The next run asks again, a file still being made is not sent, and the schedule's owner is told (`src/app/api/reports/schedules/approved`, `…/[id]/approval`; smoke now 55 checks). Pausing doesn't end an approval; changing the schedule does.
- **The file in a scheduled report's email opens only for its owner, signed in (owner decision 24 Dec 2026, "A"; built locally):** the email links to `/dashboard/reports/files/<delivery>`, which asks for sign-in, checks that the file was made for this person, and starts the download. Nobody else gets it, admins and a schedule's new owner included. The old public address (`/api/public/report-deliveries/<delivery>/download`) hands out nothing and leads to that page, so emails already sent keep working for their owner. Files are still kept 7 days (`EXPORT_FILE_RETENTION_DAYS`). Code: `getReportDeliveryDownload`, `src/lib/server/report-delivery-http.ts`.
- P3-Q15: attribution = last eligible click within 7 days, "attributed, not caused"; opens labelled estimates.

## Done

| Item | Status | Release |
|---|---|---|
| **Two names for two figures (27 Dec 2026):** "Win rate" is won out of won and lost (Pipeline by stage, This period and last period); Compare two groups now says "Won share", out of all records, as Conversion by segment does. A widget's Sharing text says who can see it ("Only you can see it.") | implemented locally | not committed |
| Reporting rollups and schedules (0008, 0009), advanced reports, dashboard tabs/drafts (0133, 0134), report sharing (0131) | deployed | Jul–Oct 2026 |
| Wave 3: B1 report scope in SQL, B19 workspace days, C9 filter bar, record-access decision, `closedAt` (0138) | deployed | 28 Oct 2026 |
| Worker PDF fix | deployed | `c606f5e` |
| **Seven WhatsApp reports (W17; 25–26 Dec 2026):** see the section below. `scripts/whatsapp-reports-smoke.ts` (300 checks) | deployed 27 Dec 2026 (`sha-9b80988`) | — |
| Email datasets, Email setup/health (WP-M), campaign analytics + attribution (WP-3L, 0199) | deployed | `sha-7eafaae` |
| **Reports follow the role's modules (27 Dec 2026):** no leads, opportunities, activities or tasks in any report for a role set to "none" for them (`src/lib/server/report-scope.ts`); the call log still lists the calls, without names and numbers of closed leads. A report whose module is off for the workspace is refused also when asked for directly (`src/lib/server/reports/access.ts`) | locally tested | — |
| **Reports an AI app designs (27 Dec 2026):** a saved report whose `config.design` describes figures, charts, tables and lists. Its page is `/dashboard/reports/custom/<id>`, drawn like an inbuilt report, with the filter bar, the records behind each number, CSV, Excel and PDF, scheduled emails (the dates follow how often it is sent), sharing and version history. Restoring an older version applies at once, because it has no draft. Rules and decisions: [mcp.md, version 2](mcp.md#version-2-27-dec-2026). `src/lib/server/designed-reports/`, `scripts/designed-reports-smoke.ts` (676 checks) | locally tested | not released |
| **One part of a saved report on a dashboard (27 Dec 2026):** a figure, chart or table as a widget that follows the dashboard's dates, owner and team; clicking it opens the records. Put there through an AI app; moved, renamed and removed on the dashboard like any widget (`src/lib/report-widget.ts`) | locally tested | not released |

## Pending

- **Report numbers and layout, review of 23 Dec 2026 ([R1–R22](../UI_REVIEW_2026-12-23.md#2-reports)): locally tested, browser checked, waiting for the release.** The review doc lists what was wrong; the entries of 23 Dec in the [LEDGER](../../LEDGER.md) say what changed.

- **Scope collected from the other docs (owner, 23 Dec 2026), locally tested and browser checked, waiting for the release:**
  - Builder and dashboards: joins and drill-down (#288), dashboard filters for dates, person and team (#289), favourites and preview (#290), a 15-second limit and the time of the result (#291), formula versions (#292), a check of every inbuilt report including empty ranges (#293), widget limits (#294), datasets of switched-off modules hidden and refused (#174), the workspace's own lead status names (UX-46), also in exported files.
  - New reports: task productivity (#239), form results (#241), counsellor productivity (#94, CP1–CP2), admissions funnel (#56, MH-7), partner performance (#69, #73, #78), opportunities reached by campaigns (#248), points and rewards (#251), payout disputes (#258). Keys and access: `src/lib/more-report-keys.ts`; code: `src/lib/server/reports/more/`.
  - Not possible with today's data: the exact question where people leave a form (only the step), which partner first brought a lead (MH-17), offers, fees and decisions (nothing writes them), disputes by reason (free text).
  - Waiting on something else: counselling quality (#95) and offer or fee reports need modules that aren't built; targets and quotas (MH-19) need new tables.
- **Calls, dispositions and counsellor performance: 12 new reports (CP1–CP12)**; locally tested and browser checked 23 Dec 2026; see the section below. Covers counsellor productivity (#94).
- **UI-18, checked 23 Dec 2026.** Built (locally tested, browser checked): one report page with charts and the same figures in a table, one shared table, "show as table" on widgets, workspace currency in reports, filters kept in the address. Added the same day (owner: A), locally tested and browser checked:
  - The library search stays when going back from a report.
  - A calculated metric can be edited by the person who made it.
  - Campaign results shows its 8 main columns, with "Show all 21 columns" (R22). The file always has all of them.
  - My points, Commission rules, payouts, partner payouts, invoices and approvals use the workspace currency.
  - Files still stop at 25,000 rows, and now say so before the export, in the file name, the notification and on the Exports page (BE-30) — [data-import-export](data-import-export.md).
- B05: a lead's marketing history (its marketing touches) is on the lead page, under Details — locally tested, browser checked (23 Dec 2026).
- Scheduled reports: every report, email reports included, can be sent as a link, or as a file to the person who set it up — locally tested (23 Dec 2026). The period follows how often they are sent (see Owner decisions).
- Piece 3 Batch D CA-19/RE-04: KPI tiles and a delivered-per-day chart on the campaign Analytics tab and Communications › Reports (`comm_campaign_overview`, `comm_campaign_daily`) — production accepted (`05c5c97`, 22 Dec); browser check owed.
- **BE-7 reports on a very large workspace: locally tested (23 Dec 2026).** Tried with 500,000 leads and opportunities, 1 million activities and 600,000 calls, in the 1.5 GB the web server has.
  - Before: "all time" took 45 to 63 seconds and up to 1.3 GB in two reports, and Reassignment impact never finished. Now the database counts activities and reads each record once.
  - A report that would load more than 300,000 records of one kind says so at once and asks for a shorter period, a person or a team (`REPORT_ROW_LIMIT` in `src/lib/server/report-too-large.ts`). At this size that is most reports over all time and some over a year; 60 and 180 days take 1 to 6 seconds. Smaller workspaces never reach it.
  - Fixed on the way: with many records created at the same moment (an import), Funnel explorer counted some twice and left others out, and showed moves back to an earlier stage that never happened.
- H5 unused `ReportDefinition` table (no code uses it, confirmed 23 Dec 2026): remove or document (round-2 §7.7).
- **Targets (part of MH-19): design approved by the owner on 27 Dec 2026 ("yes, approved"), planned, not built.** It replaces the 25 Dec design (three fixed monthly numbers). Build only when the owner says so, after the release of `fa03a99`: its own migration and its own release.
  - As many targets as wanted. Ready-made set: leads created, moved to a status, converted; opportunities created, moved to a stage, won, won value (all types or one); calls made, connected, talk time; dispositions, tasks completed; applications started, enrolled. Custom: a record type with own conditions, count or sum (the condition engine of `src/lib/server/designed-reports/`). A preview shows what it would count before saving.
  - Owner's answers, 27 Dec 2026: (1) credit when a record changes hands: chosen per target, default whoever owned it when it happened; calls and activities count for the person who did them. (2) Rewards: points at steps set per target (100%, 120%...), optional badge, each step once per period, off until turned on; the leaderboard can rank by share of target reached. (3) Points are given at once, taken back if the number drops before the period ends, final after it; points from a target can be redeemed only once its week or month has ended (other points as today). (4) Admins create targets and set every number; managers see their people's progress, people their own. (5) A number repeats until changed; one period can have its own number; optional end date; past periods keep theirs. (6) Team targets and progress (sum of its people unless typed), but only people earn rewards. (7) A record that reaches the counted status and moves on: chosen per target, default still counts, once per record per period; converted, won and enrolled count only while they stay so.
  - One target can have a weekly number, a monthly number or both, each with its own rewards. Weeks Monday to Sunday, workspace time zone. Finished periods are final.
  - Where: "My day"; a Targets report (person, team, past periods, records behind each number, export, schedule); report builder and AI-made reports; "My points", badges, leaderboard.
  - Smaller points (approved with the design): a new joiner gets the team's standard number; no automatic reduction for leave or joining mid-period; results stay with the team the person was in at the time; one notification when a target is reached, none for being behind; a change to what is counted applies from the next period; deleting archives; records a person can't open are in the number but not in the list; no targets for partner logins.
  - Bulk import: CSV with email, target, week or month, number; people matched by email whatever the capitals and spaces; preview first.
  - Data: who owned a record at the moment of a status or stage change isn't stored today, and lead status changes are only in `AuditLog`, which a workspace's retention can delete. So targets need a small history table of their own, filled from the release on; earlier periods aren't counted.
  - Not in the first version: daily targets, forecasting, automations that run when a target is reached.
- MH-19, the rest (quotas and forecasting, phase G): needs an owner go-ahead.
- **One public-holiday list for reports** (deferred by owner, 26 Dec 2026): First response and the WhatsApp reply times would both skip its days. Today neither knows public holidays, so one on a weekday counts as a working day; the WhatsApp report says so. (Voice bots has a holiday list of its own that no report reads.)
- Old checklist: all 7 reporting items (#288–#294) are built — locally tested, browser checked, 23 Dec 2026; verdicts in [../LEGACY_GAP_CHECKLIST_OPEN.md](../LEGACY_GAP_CHECKLIST_OPEN.md). M-3 is settled: score bands are hidden while model scoring is off.

## Calls, dispositions and counsellor performance: CP1–CP12 (owner, 23 Dec 2026)

Owner request: "add more inbuilt reports related to productivity, calls, counsellor performance. right now what my counsellors do is call and do disposition. need reports to track this properly with detailed reports and summaries with drilldowns." **Status: deployed 25 Dec 2026 (`b0b244f`).** The owner's answers are under Decided.

**As built**
- Reports are in the library like the others. Keys, filters and lists: `src/lib/call-report-keys.ts`; the shared query module: `src/lib/server/reports/calls/`.
- Admins set the limits (first response, good conversation, days per lead stage) and the workspace working hours in one place: Settings › Lead statuses, `/dashboard/settings/data/lead-statuses#report-working-hours`.
- "Talk time" is shown only when every call in the report came through Plivo; otherwise the column says "Call length", because MCUBE's duration may include ringing.
- Connect rate = connected calls out of finished calls. Call results and own/team performance use the same counts.
- The daily summary email is off by default and is turned on from the menu of CP1; each manager's email covers their own team. Files follow the rule for every report: only to the person whose access they use (see Owner decisions).
- Checks: `scripts/call-reports-smoke.ts` (1,669 checks); 13–405 ms per report on 84,000 calls and 50,000 dispositions.

**Before this:** Call results has totals, answer rate and talk time per person; own/team performance counts calls. No built-in report was found that breaks down dispositions, follow-ups, or leads nobody called.

| ID | Report | Answers | Main columns |
|---|---|---|---|
| CP1 | Counsellor day summary | What did each person do today? | Calls made and received, connected, connect rate, talk time, different leads called, dispositions, follow-ups set, done and overdue, first and last call, longest gap between calls |
| CP2 | Counsellor performance | Who does well, and are they improving? | CP1 totals for the period against the previous period and the team average; first response, leads moved forward, won and lost |
| CP3 | Call log | Show me the calls | Time, person, lead, direction, result, talk time, recording, linked disposition if any |
| CP4 | Calls by hour and weekday | When do leads pick up? | Calls and connect rate per hour and weekday, per person or team |
| CP5 | Disposition summary | What are the outcomes? | Outcome and sub-outcome counts and share, per person, source and opportunity type; interest level; lost reasons |
| CP6 | Disposition log | Show me the dispositions | Time, person, lead, outcome, sub-outcome, notes, next action, callback time, linked call if any, added fields |
| CP7 | Calls and dispositions that don't match | Is the team recording outcomes? | Connected calls without a disposition; dispositions without a linked call; per person |
| CP8 | Lead coverage | Which leads are being missed? | Leads owned, never called, tried but never connected, not called for N days; age since assignment |
| CP9 | Attempts per lead | How hard do we try? | Attempts before the first connected call; leads given up after 1, 2, 3 or more attempts |
| CP10 | Follow-ups and callbacks | Are promises kept? | Callbacks due, done on time, done late, missed; per person |
| CP11 | Missed incoming calls | Do we call back? | Missed calls, called back or not, time to call back, still waiting |
| CP12 | From disposition to result | Which outcomes lead to admissions? | Leads per outcome that later moved stage, were won or were lost; days taken |

**Rules for all of them**
- Calls and dispositions are counted separately and never added together (owner, 23 Dec 2026); a disposition may have no call.
- Drill-down: team → person → day → the calls or dispositions behind the number → the lead. A number and its list use the same query conditions, so they always agree.
- Filters: dates, person, team, direction, outcome, source, opportunity type. Export and scheduled delivery like the other reports.
- Access as in Q4: counsellors see themselves, managers their team, only for records they can open. Team comparison (CP2) and lead coverage of others are for managers.
- Voice-bot calls are shown apart, never credited to a counsellor. Days are workspace days.
- One shared query module for call and disposition numbers, so Call results, own performance and these reports can't differ.

**Limits found in the data**
- Talk time is the duration the phone provider sends; whether it includes ringing differs by provider (see "As built").
- Calls made from a personal phone outside click-to-call are not in the CRM; only their dispositions are.
- Availability keeps only the current status, so login hours, breaks and idle time can't be reported for past days without a new history table (a migration the owner must approve).
- Targets per person need MH-19 (new tables).

**References looked at (search summaries only, 23 Dec 2026):** [LeadSquared telephony guide](https://help.leadsquared.com/?p=21640) (total, connected, unanswered and missed calls, talk time), [LeadSquared Call Analysis Report](https://help.leadsquared.com/using-the-call-analysis-report-in-siera/), [Sprinklr voice overview](https://www.sprinklr.com/help/articles/standard-dashboard/channel-overview-voice/68342cf3c74d2f1a73c89522) (disposition split, callbacks), [NICE CXone outbound agent performance](https://help.nicecxone.com/Content/reporting/outboundreports/outboundagentperformancereport.htm) (positive outcomes). CP7–CP9 and CP12 are our own additions for a call-and-disposition team.

**Decided**
- **Connected call (owner, 23 Dec 2026, A):** the lead answered and there was some talk time. A completed call with zero talk time is not connected. A separate "Good conversation" column counts calls of 60 seconds or more; the workspace can change that limit. Call results, which counts every completed call today, moves to the same rule.
- **No good or bad labels on outcomes (owner, 23 Dec 2026, C):** reports show the count and share of each outcome only. No "positive outcome rate", no new column. CP12 still shows what happened to the lead after each outcome.
- **Not followed up: a limit per lead stage (owner, 23 Dec 2026, C).** An admin sets the number of days for each stage. A lead counts when it has had no call or disposition for longer than its stage's limit, or when a promised callback time has passed without one; a lead with a later callback isn't counted until then. Closed stages are left out; never-called leads are listed separately. Proposed so it works before anyone sets it up: 1 day for the first stage, 3 days for the others. The limits can be kept with the existing workspace settings (`TenantConfig.featureFlags`, like the record layout), so no migration is expected.
- **Follow-up limits count working days only (owner, 23 Dec 2026, A).** The owner's team's days, else the workspace's days for reports, else every day. A lead last called on Saturday with a 1-day limit is late on Tuesday when Sunday is off. Used by CP8 (not followed up) and CP9 (given up); both say which days count. Promised callbacks still go by the clock.
- **Promised callback on time: each workspace sets its own minutes, starting at 30 (owner, 23 Dec 2026, C).** From 0 to 1,440 minutes after the promised time, in Settings › Lead statuses › "Report limits and working hours" (`callbackMinutes`, kept with the other limits; no migration). After the limit a callback nobody made is missed, which also decides "Promised callback missed" in CP8. The reports state the limit in use.
- **Working time from real activity (owner, 23 Dec 2026, A):** first and last activity of the day, calls per hour, and long gaps with no call or disposition. The Online / Break / Offline switch is not used and its history is not stored; no new table.
- **Daily summary email (owner, 23 Dec 2026, A):** available, off by default. An admin or manager turns it on from the report and picks the time and recipients, using the existing scheduled reports. Each manager's email covers only their own team; at build time check that a schedule sent to several managers doesn't send one person's view to all of them.

All five questions were answered before the build.

## WhatsApp reports (W17, 26 Dec 2026)

In the library group "WhatsApp", shown only when WhatsApp is on. They use the normal report engine: filter bar, files, schedules and stars, plus their own filters for our number, account, template and source. Partner logins and people who may not read chats are refused. **Status: locally tested, reviewed.**

| Report | Shows |
|---|---|
| WhatsApp messages | Sent, delivered, read, replied, not delivered, received; by day, by our number, by source |
| WhatsApp templates | For each template: "Delivered, of sent", "Read, of sent", "Read, of delivered", "Replied, of sent", "Replied, of read" (at most 100%: people who hide their read receipts can reply without showing as read), and the counts |
| WhatsApp by person and team | The same figures per person and team |
| WhatsApp messages not delivered | Reasons in words, most common first |
| WhatsApp reply times | How long customers waited for a person's reply (usual, average, slowest tenth, bands), **by the clock and in working hours** side by side; who replied; not answered; "Waiting now", which is the inbox's own figure |
| WhatsApp opt-outs | STOP replies and leads switched to Do not WhatsApp; each lead counts once a day |
| WhatsApp billing categories | Counts per Meta category and how many were billable. No amounts |

- **Whose figure:** a message a person wrote is its sender's; every other message is the chat's, and a chat is its lead's present owner's. So after a reassignment the earlier customer and campaign messages count for the new owner, and a lead shared with a counsellor counts for its owner only.
- **Rules:** days are the workspace's; Sent includes delivered and read; "replied" means the customer wrote within 7 days, as in campaign results; a wait ends with the inbox's own "answer", a person's reply that didn't fail.
- **Working hours** are those of the lead's owner's team, else the workspace's hours for reports, else no figure (the report says how many waits that is and where to set the hours).
- A report over more than 1,000,000 messages asks for a shorter period. 240,000 messages take about a second.
- Not offered as dashboard widgets. The reports' own filters are not kept in the address.
- Code: `src/lib/whatsapp/reports.ts`, `src/lib/server/whatsapp/{report-scope,reports}.ts`, `src/lib/whatsapp-report-presentation.ts`.

## Known issues / risks

- Calculated metrics can be created and deleted but have no edit screen.
- Some dashboard widgets ignore the dashboard's date, person and team filters.
- On screens for roles that can only view Reports, the create, edit, schedule and share buttons are hidden (`savedReportRights` in `src/lib/module-access.ts`); the server refused them before too.
- Cases and telephony series follow their own module scopes; check before comparing numbers across modules.
- **Fixed by the release review of 24 Dec 2026 (each with a test):** the whole Call log and Disposition log file, and a scheduled file of them, wait for export approval like their drill-down; "Average first response" on Rep performance is weighted by leads answered (tile, widget and Counsellor performance agree); dispositions follow their lead and opportunity when records are merged and return on un-merge; Data quality counts stored values, so a viewer with phone, name or amount hidden no longer sees everything as "missing"; call record files stop at 25,000 rows with the usual note; Call results refuses more than 300,000 calls; a future callback shields a lead from "not followed up" only while nothing later settled it; a hidden opportunity title is hidden in the campaigns report; schedules use the workspace's time zone for the weekday and day of month; the WhatsApp chat's daily timeline line is no one's activity.
- Open, older than this release: a dashboard's own Activities trend widget and the report builder still count the WhatsApp chat's daily line as an ordinary activity.
- **Fixed, deployed 27 Dec 2026 (`sha-9b80988`):** every scheduled report was emailed twice. The schedule sent its own email but left its record at PENDING, and the communications worker emails PENDING records too, with their stored details as raw data. The record is no longer left at PENDING: it says failed until an email is queued, then sent. The second email carried only the report's link, which asks for sign-in since `b0b244f`. A run whose emails can't be queued at all is now recorded as failed and tried again; it used to count as sent.
- Fixed locally, 25 Dec 2026: a stored report copy that can't be made is tried again hourly, not every minute, and its failure is told once; a copy left half made by a worker that stopped is taken up again.

## Where the code is

`src/lib/server/{inbuilt-reports,report-scope,report-rollups,report-schedules,reporting-query,report-annotations,report-pdf,comm-email-reports,comm-analytics-*}.ts`, `src/lib/repositories/{reports-dashboards,report-rollups,report-schedules,dashboard-tabs}-postgres.ts`, `src/app/dashboard/reports/`, `src/app/dashboard/communications/reports/`, `src/components/dashboard/`. `src/lib/server/reports/` (calls, first response, periods, access). Smokes: `scripts/{report-scope,inbuilt-reports,call-reports,more-reports,report-builder,report-schedule-owners,hierarchy-scope}-smoke.ts`.

## Older sources

`07_REPORTING_DASHBOARDS_PRD.md`, `UI_UX_ROUND_2_PLAN.md` §8.4–§8.5, `UI_UX_IMPROVEMENT_PLAN.md`, `25_AUDIT_REMEDIATION_PLAN.md` (WP09, F11), `communications-p2/reports/WP-M-REPORT.md`, `communications-p3/reports/WP-3L-REPORT.md`, `crm-audit-bundle-new/CAPACITY_REQUIREMENTS.md`.
