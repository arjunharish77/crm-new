# 04 · End-user UX audit (core CRM) — 2026-12-03

> **Implementation follow-up — 14 December 2026:** tenant branding and one tenant-owned CRM subdomain are implemented locally; live-domain acceptance is pending. Workspace profile reflow passed the tested viewport/theme scenarios. UI-03/R2-U19 was refined after tracing the intentionally fixed day/month/year backend/formatter policy; the redundant outgoing field is removed. See [branding handoff](../TENANT_BRANDING_HANDOFF.md) and the consolidated UI backlog for exact checks and remaining work. This is not a whole-CRM or production acceptance claim.

> **Current revalidation — 14 December 2026:** the original dates, line numbers, counts and blanket status claims below describe historical snapshots. They are not the current completion record. See [UI_UX_CONSOLIDATED_REVIEW_2026-12-14.md](../UI_UX_CONSOLIDATED_REVIEW_2026-12-14.md) for verified resolved findings, partial/open work, current route/file coverage and the next implementation plan. DONE-SOURCE means only the named source complaint is resolved, not browser or production acceptance. Tenant branding is the owner's first priority: workspace, tenant login and public forms, with tenant links and verified custom domains. This update changes documentation only.

Scope: `src/app/dashboard/**` (minus Settings internals), layout/navigation, global search/create, detail shell, public pages. Read-only code review (no running app). Paths below are relative to `/Users/arjunh/Documents/crm/crm/src` unless noted.

Lens (from the owner): primary users are **Indian university / ed-tech admissions counsellors** (leads = students and parents), secondary users are SMB sales reps. Scale: 10–50 workspaces, up to 500 users. Each finding is judged on "can a counsellor work a lead fast from first call to application".

Severity: **High** = blocks or seriously slows a daily job, or misleads with wrong data. **Medium** = clear friction / inconsistency users will notice weekly. **Low** = minor friction. **Polish** = wording, casing, visual detail.
Effort: S < ½ day, M ≈ 1 day, L = several days.

> Status: written incrementally. Sections marked "(in progress)" are still being added to.

---

## 0. Core journeys — click counts vs best-in-class

| Journey (counsellor) | Today | Best-in-class (LeadSquared / HubSpot / Salesforce) | Gap |
|---|---|---|---|
| Find a lead by phone | ⌘K → type ≥4 digits → pick (3 steps). Good. | Same | none |
| Call from the record | Contact card "Call" (telephony on) — 1 click. On phone: bottom bar **Call is a plain `tel:` link**, not click-to-call, so it is not logged. | 1 click, logged | UX-12 |
| Log outcome after the call | "Log call" → pick group → outcome → (sub) → save. Not linked to the call that just happened; no auto-prompt when the call ends. | Auto pop-up at hang-up, prefilled | UX-11 (C3) |
| WhatsApp / email from record | WhatsApp = `wa.me` link (opens personal WhatsApp, **nothing logged**); Email = `mailto:` (nothing logged). Only logged path is the AI assistant's "draft message" sheet. | Template picker, sent from the CRM, logged | UX-4 |
| Schedule follow-up | "Add task" → title → Today/Tomorrow/In a week (5 pm fixed) → save (4 clicks). Any other time/owner = go to Tasks page and edit (≥ +5 clicks, leaves the record). | Inline date-time + owner, 3 clicks | UX-16 |
| Move stage (opportunity) | Stage path click (1) + reason for closed stages. Good. Lead status: inline select (1) with Undo. Good. | Same | none |
| See history | Activity tab = activities + notes only; **tasks and cases are missing**, notes/activities can't be edited or deleted. | Unified timeline incl. tasks, emails, WhatsApp, edits | UX-5, UX-6 |
| Create opportunity / application from a lead | Opportunity: More › Create opportunity (lead prefilled). **Application: impossible from the lead**; must go to Applications › New, search the lead again, re-pick program. | 1 click, prefilled | UX-7 (C5) |
| Back to my filtered list after opening a lead | Back → list **loses filter-drawer conditions and page number** (only search/quick view/sort survive). | Exact list state restored | UX-1 |

---

## 1. Prior findings status (docs/UI_UX_ROUND_2_PLAN.md)

Legend: FIXED / PARTLY / STILL OPEN / N/A (out of this reviewer's scope — Settings/platform pages, verified only where cheap).

### Part A §2 (U1–U20)

| ID | Status | Evidence (current code) |
|---|---|---|
| U1 | **VERIFY (14 Dec)** | Integration feature/role visibility needs actual disabled-module acceptance. Next: UI-14. |
| U2 | **OPEN (14 Dec)** | Integration sections/state hook remain combined; telephony tabs are an improvement, not the whole proposed split. Next: UI-14. |
| U3 | **OPEN (14 Dec)** | Quick header actions hidden on mobile are not all present in bottom More. Next: UI-06. |
| U4 | **PARTIAL (14 Dec)** | Duplicate log entry cleaned up; upcoming-task visibility remains incomplete. Next: UI-09. |
| U5 | **PARTIAL (14 Dec)** | Custom fields render; inline editing and duplicate facts remain. Next: UI-09. |
| U6 | **OPEN (14 Dec)** | Customize/templates/Saved layouts still separate. Next: UI-13. |
| U7 | **IN PROGRESS (14 Dec)** | P3 is replacing/extending campaign UX; do not duplicate it. Next: UI-20. |
| U8 | **PARTIAL (14 Dec)** | Settings search, breadcrumbs and My account description exist; discovery remains work. Next: UI-14. |
| U9 | **PARTIAL (14 Dec)** | StagePath exists; opportunity contact/channel action parity remains. Next: UI-15. |
| U10 | **VERIFY (14 Dec)** | Verify each changed summary/owner panel rather than asserting all layouts match. Next: UI-21. |
| U11 | **PARTIAL (14 Dec)** | Applications mobile cards added; several other tables and mobile actions remain. Next: UI-12. |
| U12 | **PARTIAL (14 Dec)** | Personal currency relabelling fixed; per-surface hardcoded money symbols still need review. Next: UI-18. |
| U13 | **PARTIAL (14 Dec)** | Token/type foundation delivered; uppercase/custom styles persist. Next: UI-21. |
| U14 | **PARTIAL (14 Dec)** | New platform audit/communications pages exist; tenant configuration usability still needs acceptance. Next: UI-20. |
| U15 | **OPEN (14 Dec)** | Views naming and independent Case detail pattern remain. Next: UI-15. |
| U16 | **PARTIAL (14 Dec)** | Shared settings breadcrumbs exist; custom subpage headers remain. Next: UI-14. |
| U17 | **OPEN (14 Dec)** | Direct-entry record Back fallback still absent. Next: UI-04. |
| U18 | **OPEN (14 Dec)** | Settings security approvals still named Approvals. Next: UI-14. |
| U19 | **RESOLVED — local contract (14 Dec)** | Day/month/year is an intentional backend/formatter policy; removed redundant outgoing field and show an example. See UI-03 and branding handoff. |
| U20 | **OPEN (14 Dec)** | Multiple report subsections still use hand-built tables. Next: UI-18. |

### Part B §7.5 (N1–N17)

| ID | Status | Evidence |
|---|---|---|
| N1 | **PARTIAL (14 Dec)** | Shared PhoneInput and null blank numbers exist; lead Status/Email metadata remain free-text TEXT. Next: UI-05. |
| N2 | **OPEN (14 Dec)** | ImportDialog has no active list import entry in inspected leads/opportunities pages. Next: UI-14. |
| N3 | **DONE-SOURCE (14 Dec)** | AuthProvider sets user/tenant storage scope and clears legacy shared state; retain logout tests. Next: UI-14. |
| N4 | **OPEN (14 Dec)** | Browser-local presets and separate saved views remain; no unified view switcher on core lists demonstrated. Next: UI-04. |
| N5 / C12 | **PARTIAL (14 Dec)** | Case/Application creation is added; complete go-to/search coverage is not established. Next: UI-07. |
| N6 / C4 | **PARTIAL (14 Dec)** | Start application/Create case and application back-links exist; lead tabs still lack related Cases/Applications. Next: UI-08. |
| N7 | **PARTIAL (14 Dec)** | Custom-field columns and application mobile cards exist; bulk/export/mobile parity remains. Next: UI-12. |
| N8 | **OPEN (14 Dec)** | Onboarding pipeline readiness still tests OpportunityType count rather than meaningful configuration. Next: UI-13. |
| N9 | **PARTIAL (14 Dec)** | Current account/automation/connector copy still needs contextual cleanup. Next: UI-21. |
| N10 | **OPEN (14 Dec)** | Nav/page/tab terminology still differs (Lists/Lead Lists, Views/Smart Views). Next: UI-14. |
| N11 | **OPEN (14 Dec)** | Header account menu still lacks Help/docs/what is new. Next: UI-14. |
| N12 | **DONE-SOURCE (14 Dec)** | Metrics use shared confirmation flows; do not count custom confirm as native. Next: UI-18. |
| N13 | **OPEN (14 Dec)** | Header shortcut hint still hardcodes Command-K; broader shortcut coverage not established. Next: UI-14. |
| N14 | **OPEN (14 Dec)** | ASCII ellipses/dashes and internal/raw copy persist; contextual copy pass remains. Next: UI-21. |
| N15 | **PARTIAL (14 Dec)** | Several empty-state actions exist; setup/import/export dead-end discovery remains. Next: UI-14. |
| N16 | **PARTIAL (14 Dec)** | Application links/contact/stage/history are no longer a disconnected stub; full workflow acceptance remains. Next: UI-08. |
| N17 | **DONE-SOURCE (14 Dec)** | Retired custom-object navigation is absent; do not recreate it. Next: UI-14. |

### Part B §7.6 (C1–C11)

| ID | Status | Evidence |
|---|---|---|
| C1 | **DONE-SOURCE (14 Dec)** | Shared contextual-record defaults cover lead/opportunity/case/application and header dialogs. Next: UI-08. |
| C2 | **DONE-SOURCE (14 Dec)** | OpportunityForm now uses RecordPicker. Next: UI-07. |
| C3 | **PARTIAL (14 Dec)** | ActiveCallProvider now tracks callLogId and prompts outcome; independent manual record logging still needs verification. Next: UI-06. |
| C5 | **PARTIAL (14 Dec)** | Start application/Create case and application back-links exist; lead tabs still lack related Cases/Applications. Next: UI-08. |
| C6 | **DONE-SOURCE (14 Dec)** | Existing opportunity-to-lead defaulting is preserved; no duplicate implementation needed. Next: UI-08. |
| C7 | **OPEN (14 Dec)** | No live duplicate-preview integration demonstrated in active LeadForm/DynamicFormRenderer. Next: UI-05. |
| C8 | **OPEN (14 Dec)** | RecordPicker has no recent-item section; fixed first-100 complaint is separately resolved. Next: UI-07. |
| C9 | **DONE-SOURCE (14 Dec)** | Existing report-filter-bar remains; broader report-library acceptance is separate. Next: UI-18. |
| C10 | **DONE-SOURCE (14 Dec)** | Shared record context and Case dialog accept requester/lead/opportunity defaults. Next: UI-08. |
| C11 | **VERIFY (14 Dec)** | No new evidence for this historical criterion. Next: UI-24. |

### Part B §7.7 (H1–H5)

| ID | Status | Evidence |
|---|---|---|
| H1 | **OPEN (14 Dec)** | Record-level duplicate/merge discovery still needs contextual entry. Next: UI-10. |
| H2 | **OPEN (14 Dec)** | Record note composer has no mention picker. Next: UI-09. |
| H3 | **OUTSIDE UI (14 Dec)** | Product-model/backend enhancement; no UI-only completion claim. Next: UI-23. |
| H4 | **PARTIAL (14 Dec)** | Lead/opportunity history feed expanded; Case/application/task history parity not complete. Next: UI-09. |
| H5 | **OUTSIDE UI (14 Dec)** | Backend/data/ML requirement, not closed by UI review. Next: UI-17. |

### Part B §7.8 (A1–A8, F10, M1)

| ID | Status | Evidence |
|---|---|---|
| A1 | **OPEN (14 Dec)** | WorkspaceTabs uses role group/aria-pressed rather than a linked tab/panel pattern. Next: UI-11. |
| A2 | **VERIFY (14 Dec)** | Touch/keyboard Kanban affordances require an exercised populated board, not source assumptions. Next: UI-12. |
| A3 | **VERIFY (14 Dec)** | Touch/keyboard Kanban affordances require an exercised populated board, not source assumptions. Next: UI-12. |
| A4 | **OPEN (14 Dec)** | WorkspaceTabs uses role group/aria-pressed rather than a linked tab/panel pattern. Next: UI-11. |
| A5 | **PARTIAL (14 Dec)** | Some application/option loaders use role=status; consistent announcements/skeletons across modules not complete. Next: UI-11. |
| A6 | **OPEN (14 Dec)** | WorkspaceTabs uses role group/aria-pressed rather than a linked tab/panel pattern. Next: UI-11. |
| A7 | **OPEN (14 Dec)** | Contact WhatsApp anchor contains a size-4 icon without an explicit padded target; measure spacing/equivalent action. Next: UI-06. |
| A8 | **VERIFY (14 Dec)** | Notification fixed width exists, but collision sizing must be exercised before claiming overflow. Next: UI-12. |
| F10 | **PARTIAL (14 Dec)** | Icon/confirmation primitives improved; GlobalSearch accessible DialogTitle still needs work. Next: UI-11. |
| M1 | **PARTIAL (14 Dec)** | Applications now have mobileCard; Cases/lists/views/submissions still require responsive workflow work. Next: UI-12. |

---

## 2. Findings by area

### 2.1 Navigation & information architecture

**UX-1 · High · Lists forget filters and page when you come back from a record**

> **14 Dec recheck: PARTIAL.** Query/quick-view/sort persist; detailed filters and page remain local state. Next: UI-04 in the consolidated plan.

- Evidence: `app/dashboard/leads/page.tsx:66-68,73` (`urlFilters`, `filterGroups`, `paginationModel` are local state); `applyFilterGroups` (`:165-172`) never writes the URL; record Back is `router.back()` (`leads/[id]/page.tsx:236`). Same in `opportunities/page.tsx:92-100,204-211`, `cases/page.tsx:47,55-58` (all filters local), `tasks/page.tsx` (page local).
- User experiences: a counsellor filters "Source = Shiksha, Owner = me, page 3", opens a lead, presses Back → page 1, drawer filters gone (only search/quick view/sort survive). A My-day "View all" link lands with `?filters=` that then goes stale as soon as she changes filters, so Back restores the *old* filters.
- Change: keep filters and page in the URL (`useUrlState` for `filters` and `page`), replace history on change; Cases filters too.
- Effort: S–M.

**UX-2 · Medium · Navigation names don't match page names (N10 still open)**

> **14 Dec recheck: OPEN.** Nav/page/tab terminology still differs (Lists/Lead Lists, Views/Smart Views). Next: UI-14 in the consolidated plan.

- Evidence: `NavigationDrawer.tsx:141` "Campaigns" → `marketing/page.tsx:266` "Campaigns" or "Journeys", browser tab "Marketing" (`lib/page-titles.ts:21`); nav "Lists" → "Lead Lists" (`lists/page.tsx:230`); nav "Views" → "Smart Views" (`views/page.tsx:585`); nav "Exports" (partners) / palette "Exports" → page "Your exports" (`exports/page.tsx:220`); "Approvals" twice.
- Change: one name each; page H1 = nav label = tab title.
- Effort: S.

**UX-3 · Medium · Exports page has no home in the menu for internal users**

> **14 Dec recheck: OPEN.** Your exports exists; header account menu still has no export-history entry. Next: UI-14 in the consolidated plan.

- Evidence: comment at `NavigationDrawer.tsx:53-54` ("Exports moved into each list's Export menu"); internal nav has no Exports; reachable only via ⌘K "Exports" or the toast "Open" action (`components/exports/queue-export-button.tsx:139-146`). An export waiting for approval or ready later in the day is hard to find again.
- Change: link "Your exports" in the account menu and in each Export popover ("See your exports"); badge when one is ready (notification already exists?).
- Effort: S.

**UX-8 · Medium · No breadcrumbs or reliable "up" on records**

> **14 Dec recheck: OPEN.** Lead/opportunity record Back still calls router.back without direct-entry fallback. Next: UI-04 in the consolidated plan.

- Evidence: `detail-page-header.tsx:55` (Back button only, uses caller's `onBack`); leads/opps `router.back()`; applications full-width "Back to applications" button (`applications/[id]/page.tsx:35-37`); lists `router.push("/dashboard/lists")`.
- Change: small breadcrumb "Leads › Aarav Rao" (link to list with last list state, see UX-1) and Back falls back to the list (U17).
- Effort: S.

**UX-9 · Low · Menu group state and "Pinned" list are incomplete**

> **14 Dec recheck: PARTIAL.** Personal pinning exists; options still omit several destinations; group persistence needs verification. Next: UI-14 in the consolidated plan.

- Evidence: group open/closed state not persisted (`NavigationDrawer.tsx:75`); pin-able modules omit Applications, Approvals, Voice bots, Exports (`components/account/personal-preferences.tsx:19-35`).
- Effort: S.

**UX-10 · Low · Partner menu labels are Title Case ("My Leads", "My Opportunities", "My Payouts")**

> **14 Dec recheck: VERIFY.** Partner wording needs real partner-role acceptance; do not infer from admin fixtures. Next: UI-21 in the consolidated plan.

- Evidence: `NavigationDrawer.tsx:119-126`. Internal menu uses sentence case ("Call center").
- Effort: S (Polish).

### 2.2 Global search, command palette and Create menu

**UX-13 · High · Search can't find what counsellors search for**

> **14 Dec recheck: PARTIAL.** Lead phone matching exists in global search; entity breadth, opportunity matching and see-all remain limited. Next: UI-07 in the consolidated plan.

- Evidence: `lib/server/crm.ts:2523-2534` — leads by name/email/company/phone; opportunities by **title only**; no cases (case number), no applications (application number), no lists/campaigns/reports; 8 per type, no "See all in Leads". Activities show only notes text (`global-search.tsx:392-398`), tasks title only (`:380-386`).
- User experiences: a parent calls quoting application no. "APP-2026-0042" or case "#311" — search returns nothing. Searching a student's name doesn't surface their opportunity unless the title contains the name.
- Change: add cases (#number, subject, requester), applications (number, applicant), opportunity by lead name; "See all N in Leads" row that opens `/dashboard/leads?q=`; show type + date on activity/task rows.
- Effort: M.

**UX-14 · Medium · Command palette "go to" covers 4 pages; Create covers 4 record types**

> **14 Dec recheck: PARTIAL.** Case/Application creation is added; complete go-to/search coverage is not established. Next: UI-07 in the consolidated plan.

- Evidence: `global-search.tsx:83` (`nav-views, nav-reports, nav-exports, nav-automations`) and `:222-227`; Create menu `header.tsx:133-145` (Lead, Opportunity, Task, Activity). No Leads, Opportunities, Tasks, Cases, Applications, Call center, Notifications, Approvals; no Create case / application / note.
- Change: generate go-to commands from the nav model; add Case and Application to Create (module-gated).
- Effort: S.

**UX-15 · Medium · Create › Task leaves the page you were on**

> **14 Dec recheck: OPEN.** Header Create Task still pushes the task destination rather than an in-context dialog. Next: UI-16 in the consolidated plan.

- Evidence: `header.tsx:140` and `global-search.tsx:216` push `/dashboard/tasks?create=1…`. On a lead page the user is taken to the Tasks list to fill the dialog and stays there after saving.
- Change: open the task dialog in place (the record composer already exists) and stay on the record.
- Effort: S.

**UX-17 · Low · Search dialog details**

> **14 Dec recheck: PARTIAL.** Extra cmdk filtering is disabled; global search DialogTitle is still absent in the inspected source. Next: UI-07 in the consolidated plan.

- Evidence: no `DialogTitle` (`global-search.tsx:290-291`, F10); header placeholder "Search or run a command..." (three dots) vs dialog "Search leads, opportunities, tasks… or type a command" (`header.tsx:112`, `global-search.tsx:297`); group heading "Favorites" (US) while UI elsewhere says "colour" (UK) (`global-search.tsx:312`, `header.tsx:204`); "⌘K" shown on Windows (`header.tsx:115`).
- Effort: S.

### 2.3 Dashboard home ("My day")

**UX-18 · Medium · "Follow-ups due" (activities) and "Tasks due" are two different to-do systems**

> **14 Dec recheck: VERIFY.** Task and activity queues need a deliberate combined workflow; not certified by source inventory. Next: UI-13 in the consolidated plan.

- Evidence: `components/dashboard/my-day.tsx:70-85,166-168` — overdue/today **tasks** plus "Follow-ups due" = **activities** with a `dueAt`; activities also have Due/Completed and a bulk "Mark completed" (`app/dashboard/activities/page.tsx:175,312`). The activity form asks "Due Date (optional)" (`activities/activity-form.tsx:219`).
- User experiences: a counsellor can't tell whether to create a task or an activity with a due date for a call-back; follow-ups live in two lists, the Tasks page doesn't show the activity ones.
- Change: decide one model (tasks for future work, activities for things that happened); stop asking for a due date on activities, or show due activities as tasks everywhere.
- Effort: M (decision + UI).

**UX-19 · Low · My day greeting uses the browser clock, cards use workspace time**

> **14 Dec recheck: VERIFY.** Greeting/workspace-time consistency not newly reproduced; keep a timezone acceptance case. Next: UI-13 in the consolidated plan.

- Evidence: `my-day.tsx:52-55,156-157` (`new Date()` hours, `setHours(23,59…)` local) vs `formatWorkspace*` elsewhere.
- Effort: S.

**UX-20 · Medium · First-run checklist misleads (N8) and sits above the page title**

> **14 Dec recheck: OPEN.** Onboarding pipeline readiness still tests OpportunityType count rather than meaningful configuration. Next: UI-13 in the consolidated plan.

- Evidence: see N8; banner is rendered before `<PageHeader title="Dashboard">` (`app/dashboard/page.tsx:28-30`), and the dismiss "X" permanently hides it for the whole workspace with no undo or confirm (`onboarding-checklist-banner.tsx:39-49,61`).
- Effort: S.

### 2.4 Leads list

**UX-21 · Medium · No Import on the Leads page (N2)**

> **14 Dec recheck: OPEN.** ImportDialog has no active list import entry in inspected leads/opportunities pages. Next: UI-14 in the consolidated plan.

- Evidence: `leads/page.tsx:358-374` (Create lead, Export, "Lead + opportunity"); `components/data/import-dialog.tsx` unused. Onboarding step "Add or import your leads" → `/dashboard/leads` (`onboarding-readiness-postgres.ts:73`).
- User experiences: an admissions team that gets a fair/expo list in Excel must find Settings › Integrations (admins only).
- Change: "Import" next to Export (permission-gated), opening the existing import flow.
- Effort: M.

**UX-22 · Medium · Row actions are thin; no WhatsApp/email, "Add task" navigates away**

> **14 Dec recheck: PARTIAL.** Desktop menus exist; mobile cards do not inherit desktop row actions/selection. Next: UI-06 in the consolidated plan.

- Evidence: `leads/page.tsx:445-458` — Preview, Edit, Call (`tel:`), Add task = link to Tasks page.
- Change: Call (click-to-call when telephony), WhatsApp, Log outcome, Add task (dialog in place), Change owner.
- Effort: S.

**UX-23 · Medium · "Lead + opportunity" button label is unclear**

> **14 Dec recheck: VERIFY.** Validate the current combined-create label with its actual workflow before renaming. Next: UI-21 in the consolidated plan.

- Evidence: `leads/page.tsx:366-372`, `opportunities/page.tsx:476` (`triggerLabel="Lead + opportunity"`) sits next to "Create lead".
- User experiences: two create buttons; the second's meaning (a contextual form that creates both) isn't obvious.
- Change: put it inside the Create split-button menu as "Create lead with opportunity (form)" or name the form.
- Effort: S.

**UX-24 · Low · Bulk assign has no error handling**

> **14 Dec recheck: DONE-SOURCE.** Current bulk assignment handles try/catch/finally and reports errors; old no-handler complaint is obsolete. Next: UI-04 in the consolidated plan.

- Evidence: `leads/page.tsx:302-317` and `opportunities/page.tsx:404-419` use `try/finally` with no `catch` — a network error leaves the dialog open with no message.
- Effort: S.

**UX-25 · Low · Header count shows all leads, not the filtered count**

> **14 Dec recheck: VERIFY.** Filtered totals versus workspace total needs a populated/filtered count acceptance test. Next: UI-21 in the consolidated plan.

- Evidence: `leads/page.tsx:356` (`categoryCounts.all`) while the table shows `totalItems`. Activities page does it right ("N matching", `activities/page.tsx:198`).
- Effort: S.

**UX-26 · Low · Filter drawer exposes model internals**

> **14 Dec recheck: VERIFY.** Builder field labels need metadata-aware review; raw keys alone are not proof of visible copy. Next: UI-05 in the consolidated plan.

- Evidence: filter fields "Score confidence", "Likelihood to convert", "Stall risk" as raw numbers; Source is free text (`leads/page.tsx:390-397`).
- Change: source as a picker of known sources; scores as bands/sliders with %.
- Effort: S.

### 2.5 Lead create / edit form

**UX-27 · High · The lead form takes anything (N1) — status is a text box saying "NEW"**

> **14 Dec recheck: PARTIAL.** Shared PhoneInput and null blank numbers exist; lead Status/Email metadata remain free-text TEXT. Next: UI-05 in the consolidated plan.

- Evidence: `lib/server/metadata.ts:14-19` (Name label "Lead Name", status `TEXT` default `"NEW"`, source/email/phone `TEXT`); `components/forms/dynamic-field.tsx:43-58` (no `type="email"`/`"tel"`, no `inputMode`, no `autoComplete`). Group heading "General Information" (`DynamicFormRenderer.tsx:229`). Submit button "Save lead" (`:285`). Toast "lead saved successfully" (`:192`). No owner, no tags.
- User experiences: a counsellor types "intrested" in Status and gets a server rejection; on a phone the numeric keypad doesn't appear for Phone; parents' numbers can't be added separately (single phone field).
- Change: status select (workspace statuses), source picker, email/phone inputs with validation and +91 default, owner picker defaulting to me, sentence-case labels, toast "Lead created" with "Open" action.
- Effort: M.

**UX-28 · High · No duplicate check while typing (C7) — counsellors re-enter the same student**

> **14 Dec recheck: OPEN.** No live duplicate-preview integration demonstrated in active LeadForm/DynamicFormRenderer. Next: UI-05 in the consolidated plan.

- Evidence: `lib/api.ts:149-150` — after save, "Saved with a duplicate match: X" toast only.
- User experiences: the same student enquires via website, Shiksha and a walk-in; three leads are created and three counsellors call the family.
- Change: on email/phone blur call the dedupe check and show "Possible duplicate: Aarav Rao (owner Priya) · Open" inside the dialog before saving.
- Effort: M.

**UX-29 · Medium · After creating a lead nothing takes you to it**

> **14 Dec recheck: VERIFY.** Choose/test post-create open/stay behaviour; do not impose a new navigation preference silently. Next: UI-05 in the consolidated plan.

- Evidence: `app/dashboard/leads/create-lead-dialog.tsx:61-67` closes the dialog and calls `onSuccess`; from the global Create menu the list isn't even visible (`header.tsx:230-235`).
- Change: toast with "Open lead" action, or open the new record directly (like cases do: `cases/page.tsx:193`).
- Effort: S.

**UX-30 · Polish · Dialog copy**

> **14 Dec recheck: OPEN.** Active dynamic form still uses Lead Name/General Information and mixed Save/create wording. Next: UI-21 in the consolidated plan.

- Evidence: "Add a new prospect to your CRM" (`create-lead-dialog.tsx:48`), "Edit Lead" / "Update lead details and classification" (`edit-lead-dialog.tsx:61-62`), "Unable to load lead details." (`:80`).
- Effort: S.

### 2.6 Lead record

**UX-4 · High · Email and WhatsApp from the record are not CRM actions**

> **14 Dec recheck: IN PROGRESS.** Existing contact anchors are still external; new Communications send/history work is owned by P2/P3. Next: UI-06 in the consolidated plan.

- Evidence: Email `mailto:` (`leads/[id]/page.tsx:265`), WhatsApp `https://wa.me/…` icon link (`:273-275`), opportunity has no WhatsApp (`opportunities/[id]/page.tsx:273-285`). The only in-app send is inside the AI assistant sheet (`components/ai/ai-assistant-panel.tsx:155-170`).
- User experiences: in Indian admissions WhatsApp is the primary channel. Messages sent this way go from the counsellor's personal WhatsApp, are not logged on the timeline, can't use approved templates, and are invisible to the manager. Email the same.
- Change: "WhatsApp" and "Email" quick actions that open a composer with workspace templates (and the AI draft as an option), send via the configured channel, and log to the timeline; keep `wa.me` only as a fallback when no channel is connected (and log a "WhatsApp (personal)" activity).
- Effort: L (depends on messaging channels wave 5).

**UX-5 · High · Activity history is incomplete and can't be corrected**

> **14 Dec recheck: PARTIAL.** Record feed/history coverage expanded; note/allowed activity correction controls remain absent there. Next: UI-09 in the consolidated plan.

- Evidence: feed shows activities + notes only (`record-activity-feed.tsx:64-66`), no tasks, cases, emails/WhatsApp (those are in a separate Communications tab), stage/status changes are in History. `components/timeline/timeline.tsx` has no edit/delete; the API supports `PATCH/DELETE /api/notes/[id]` and `PATCH /api/activities/[id]`, but no screen uses them (`components/common/notes-panel.tsx` is unused).
- User experiences: a mistyped note ("parent agreed to pay 2L" on the wrong student) stays forever; a task added from the record "disappears" (U4).
- Change: unified timeline with type chips (Activities, Notes, Tasks, Messages, Changes); per-item menu Edit / Delete (own items, with history); upcoming-tasks strip on top.
- Effort: M.

**UX-6 · High · No Cases or Applications on the lead (N6/C4/C5)**

> **14 Dec recheck: PARTIAL.** Start application/Create case and application back-links exist; lead tabs still lack related Cases/Applications. Next: UI-08 in the consolidated plan.

- Evidence: tabs `leads/[id]/page.tsx:57`; More menu `:213-227` (Create case exists, Create application doesn't); application detail doesn't link back (`applications/[id]/page.tsx:49-57`).
- User experiences: the counsellor's core path is enquiry → counselling → application → documents → fee. From the student's record she cannot see or start the application; from the application she cannot jump to the student to call them.
- Change: Applications tab (with stage) and Cases tab with counts; "Start application" prefilled (lead, opportunity, program from opportunity type, owner = record owner); application header links to lead and opportunity with Call/WhatsApp.
- Effort: M.

**UX-7 · Medium · Record actions you'd expect are missing: Delete, Merge, Follow, Print/Share link**

> **14 Dec recheck: PARTIAL.** Share and existing record menus exist; merge/delete/follow policies need coherent record exposure. Next: UI-09 in the consolidated plan.

- Evidence: lead menu (`leads/[id]/page.tsx:213-227`) and opportunity menu (`opportunities/[id]/page.tsx:208-221`) have no Delete (only bulk delete on the list), no Merge/Find duplicates (H1), no Follow/Watch, no "Copy link".
- Effort: S (delete/copy link), M (merge).

**UX-12 · Medium · Phone bottom bar is a different, weaker toolset**

> **14 Dec recheck: OPEN.** Header quick actions hide below md; bottom bar does not inherit all of them. Next: UI-06 in the consolidated plan.

- Evidence: `leads/[id]/page.tsx:393-409`: Call = plain `tel:` (bypasses click-to-call logging/compliance blocks in `hooks/use-click-to-call.ts`), Log, Note, More; Add task, AI assistant, Forms, WhatsApp unreachable (U3). Same at `opportunities/[id]/page.tsx:367-383`.
- User experiences: counsellors in the field use phones most; they can't add a follow-up task from the record on a phone.
- Change: Call → click-to-call when telephony is on; add "Task" and "WhatsApp" to the bar or More.
- Effort: S.

**UX-31 · Medium · Facts duplicated; custom fields read-only (U5)**

> **14 Dec recheck: PARTIAL.** CustomFieldList renders values; inline editing and duplicate facts remain incomplete. Next: UI-09 in the consolidated plan.

- Evidence: Key facts Company/Source/Created (`:283-290`) repeat in Details (`:322-335`); `CustomFieldList` read-only (`:336`); Tags not editable on the record.
- Change: single facts card with inline edit (click-to-edit), custom fields in their groups.
- Effort: M.

**UX-32 · Low · "Opportunities (n)" caps at 100 silently**

> **14 Dec recheck: OPEN.** Lead linked-opportunity load still needs explicit totals/pagination instead of an unexplained cap. Next: UI-08 in the consolidated plan.

- Evidence: `leads/[id]/page.tsx:117` (`limit=100`) — fine for leads; note only.
- Effort: S.

**UX-33 · Low · WhatsApp icon is a 16px target with no visible label**

> **14 Dec recheck: OPEN.** Contact WhatsApp anchor contains a size-4 icon without an explicit padded target; measure spacing/equivalent action. Next: UI-06 in the consolidated plan.

- Evidence: `leads/[id]/page.tsx:273-275` (`size-4` icon inside `<a>` with no padding) — under the 24px minimum (WCAG 2.5.8).
- Effort: S.

**UX-34 · Medium · Lead preview sheet has a dead "Edit" button and no useful facts**

> **14 Dec recheck: SUPERSEDED.** Old lead-quick-view.tsx is deleted; current RecordPreview/list edit actions need their own acceptance. Next: UI-06 in the consolidated plan.

- Evidence: `components/common/record-preview.tsx:111-114` — `<Button variant="outline"><Pencil/>Edit</Button>` with **no onClick**; shows only "Primary Contact" + Company (uppercase labels, `:97,105`), "Full Details" / "Open Full View" / "Record Preview" Title Case (`:70,74,117`); "Loading record details..." text, "No data found".
- User experiences: the eye icon on every lead row opens a sheet that can't do anything; Edit does nothing.
- Change: show status, owner, last activity, next task, quick actions (Call, WhatsApp, Log, Task); wire Edit or remove it.
- Effort: S.

### 2.7 Composer (note / task) and owner change

**UX-16 · Medium · "Add task" offers only Today/Tomorrow/In a week at 5 pm, me as owner**

> **14 Dec recheck: OPEN.** Record composer still offers restricted due presets; richer owner/date flow remains work. Next: UI-16 in the consolidated plan.

- Evidence: `components/detail-shell/record-composer.tsx:17-26,119-137` ("Due at 5 pm. Change the time, owner or details later on the Tasks page."); 5 pm is the **browser's** clock, not the workspace time zone; no task type (call/visit/email), no priority, no owner.
- User experiences: "Call back the father at 7:30 pm tomorrow" — impossible without leaving the record.
- Change: date-time picker with quick chips, owner (default me), type; Enter to save stays.
- Effort: S.

**UX-35 · Low · Owner change rules differ between records**

> **14 Dec recheck: VERIFY.** Owner policy must be checked with actual roles; do not unify unlike permissions cosmetically. Next: UI-15 in the consolidated plan.

- Evidence: lead/opportunity reason optional (`components/detail-shell/owner-control.tsx:77`); case reason required (`cases/[id]/page.tsx:200-203,548`); bulk reason required.
- Effort: S.

**UX-36 · Low · @mentions not available in notes (H2)** — see prior table. Effort M.

> **14 Dec recheck: OPEN.** Record note composer remains plain text without a mention-picker flow. Next: UI-09 in the consolidated plan.


### 2.8 Opportunities list / board / record

**UX-37 · High · Opportunity create picks the lead from a 100-item dropdown (C2)**

> **14 Dec recheck: DONE-SOURCE.** OpportunityForm now mounts RecordPicker instead of preloading 100 leads. Next: UI-07 in the consolidated plan.

- Evidence: `opportunities/opportunity-form.tsx:84,115-122`; label "(email)" renders "Name ()" when email is empty (`:121`). When opened from a lead that is not among the newest 100, the Select's value has no matching item, so it shows "Select a lead" although a lead is set.
- User experiences: in any real workspace (thousands of students) the counsellor cannot find the student; from a record it looks unselected.
- Change: `RecordPicker entity="lead"` (already used in tasks).
- Effort: S.

**UX-38 · Medium · Opportunity form fields are raw (Priority text "MEDIUM", "Amount" vs "Value")**

> **14 Dec recheck: PARTIAL.** Lead picker/type/stage controls improved; metadata still presents raw priority/text/value terminology. Next: UI-05 in the consolidated plan.

- Evidence: `lib/server/metadata.ts:29-35` (Title Case "Opportunity Type", "Expected Close Date"; Priority `TEXT` default "MEDIUM"); list/detail say "Value" (`opportunities/page.tsx:280`, `[id]/page.tsx:258`).
- Effort: S.

**UX-39 · Medium · Board: edit pencil invisible on touch; no "drop here" in empty columns; type must be chosen first**

> **14 Dec recheck: VERIFY.** Touch/keyboard Kanban affordances require an exercised populated board, not source assumptions. Next: UI-12 in the consolidated plan.

- Evidence: `components/opportunities/kanban-card.tsx` (edit button `opacity-0 … group-hover:opacity-100`); empty column renders nothing (`kanban-board.tsx:147-157`); board shows "Choose an opportunity type" until picked (`opportunities/page.tsx:542-551`); screen readers hear ids (A3).
- Effort: S.

**UX-40 · Low · List has no bulk stage change and no per-row stage menu**

> **14 Dec recheck: VERIFY.** Bulk stage and per-row stage acceptance must be exercised on the current list/permission set. Next: UI-06 in the consolidated plan.

- Evidence: selection actions Assign/Voice bot/Delete only (`opportunities/page.tsx:569-575`); row menu Edit/Open lead (`:514-517`).
- Effort: S.

### 2.9 Tasks

**UX-41 · Medium · The task editor is one very long dialog**

> **14 Dec recheck: OPEN.** Full task editor remains long; progressive disclosure and quick/full entry need harmonising. Next: UI-16 in the consolidated plan.

- Evidence: `tasks/page.tsx:810-940` — title, description (single-line `<Input>`, `:832`), status, priority, owner, due, reminder, recurrence+escalation, lead, opportunity, related activity, comments, add comment, NBA panel, checklist & dependencies, team queue — all in a `maxWidth="sm"` dialog.
- User experiences: quick edits (move due date) require scrolling a phone-height dialog; description can't hold multiple lines.
- Change: drawer with sections (Basics first; Repeat/escalate, Checklist, Queue collapsed); multi-line description; inline due-date change from the row (snooze menu: +1h, tomorrow 10 am, next week).
- Effort: M.

**UX-42 · Low · "Calendar" view is a list of lanes**

> **14 Dec recheck: VERIFY.** Current calendar-lane presentation is an enhancement/label question, not a failed month calendar. Next: UI-16 in the consolidated plan.

- Evidence: `tasks/page.tsx:970,1036` (`calendarLanes`; Days/Weeks/Months grouping). Users expecting a calendar grid will be surprised.
- Change: rename to "Agenda" or build a week grid.
- Effort: S (rename).

**UX-43 · Low · "Related to" opens a popover, not the record**

> **14 Dec recheck: VERIFY.** Test direct record navigation versus preview consistently across task-related links. Next: UI-16 in the consolidated plan.

- Evidence: `tasks/page.tsx` columns "Related to" (`RecordPreviewPopover` button). One more click to call the student from a task.
- Change: link + inline Call icon.
- Effort: S.

### 2.10 Activities

**UX-44 · Medium · Activities can't be edited or deleted anywhere**

> **14 Dec recheck: OPEN.** Active feed exposes no permitted activity edit entry; unsupported deletion must not be invented. Next: UI-09 in the consolidated plan.

- Evidence: row menu = Open lead / Open opportunity / Mark completed (`activities/page.tsx:262-280`); timeline has no item menu (UX-5).
- Effort: S–M.

**UX-45 · Polish · Activity form labels Title Case and date-only due**

> **14 Dec recheck: OPEN.** Activity fallback metadata still has Activity Type/General Information/Due At and date-only type. Next: UI-21 in the consolidated plan.

- Evidence: `activities/activity-form.tsx:56-61,147,219,239,264` ("Activity Type *", "Due Date (optional)", "Related Lead", "Related Opportunity"); `dueAt` is `DATE` (no time).
- Effort: S.

### 2.11 Lists & Smart Views

**UX-46 · High · Smart-list status filter is hard-coded to NEW/QUALIFIED/CONTACTED/LOST/CONVERTED**

> **14 Dec recheck: PARTIAL.** Smart-view field definitions now accept workspace status options; verify every builder consumer, not one dropdown. Next: UI-05 in the consolidated plan.

- Evidence: `app/dashboard/lists/page.tsx:29-38`. Same hard-coded statuses in `components/forms/crm-placement-editor.tsx:58`, `components/forms/form-editor.tsx:197`, `app/dashboard/automations-v2/[id]/builder-shared.tsx:76`, `reports/_components/custom-report-builder.tsx:31` (plus settings pages). The workspace's own lead statuses (`useLeadStatuses`) are used on the Leads page.
- User experiences: an admissions workspace with statuses like "Counselled", "Application started", "Fee paid" cannot build a smart list or automation on them; picking "Qualified" silently matches nothing.
- Change: use the workspace status list everywhere (`useLeadStatuses`).
- Effort: S.

**UX-47 · Medium · Lists pages use a different style and Title Case**

> **14 Dec recheck: OPEN.** Lists renders Lead Lists with mixed Title Case and a separate presentation. Next: UI-21 in the consolidated plan.

- Evidence: `lists/page.tsx:113` validation by toast ("List name is required") instead of inline; headers "List Name", "Modified On" (`:155,197`); `lists/[id]/page.tsx` "Lead Name", "Created On", "Untitled Lead", "-" for empty (others use "—"); no phone cards.
- Effort: S.

**UX-48 · Medium · Three saved-filter systems, no Views switcher on lists (N4)** — see prior table. Effort M–L.

> **14 Dec recheck: OPEN.** Browser-local presets and separate saved views remain; no unified view switcher on core lists demonstrated. Next: UI-04 in the consolidated plan.


### 2.12 Reports

**UX-49 · Low · Report library state not kept; odd "Export report list" action**

> **14 Dec recheck: VERIFY.** Report library tab/filter return behaviour and export-list affordance need current interaction acceptance. Next: UI-18 in the consolidated plan.

- Evidence: `reports/page.tsx:29` search is local state; secondary action "Export report list" (`:72`) is of little use next to Schedules/Metrics.
- Effort: S.

(U20 still open — see table.)

### 2.13 Marketing (campaigns)

**UX-50 · Medium · Campaign screen (U7) plus misleading messages**

> **14 Dec recheck: IN PROGRESS.** Legacy marketing page remains; P3 campaign/template/audience/scheduling work is actively landing locally. Next: UI-20 in the consolidated plan.

- Evidence: see U7; plus `marketing/page.tsx:268` error "Marketing data could not be loaded. **Your draft has been kept.**" (there's no draft on this page); launch failure always says "Approve the campaign before launch and confirm the audience has recipients" whatever the server said (`:214`); generic "Failed to update campaign status" (`:164`); the first campaign is auto-selected on load (`:131-137`) so the action panel acts on something the user didn't pick; Suppress has no confirmation or address validation (`:229-243`); Delivery/Sender tables show raw `channel`/`status` values.
- Effort: M.

### 2.14 Call center & telephony

**UX-11 · High · Call outcomes aren't tied to the call, and nothing prompts for them (C3)**

> **14 Dec recheck: PARTIAL.** ActiveCallProvider now tracks callLogId and prompts outcome; independent manual record logging still needs verification. Next: UI-06 in the consolidated plan.

- Evidence: no caller passes `callLogId` (only `log-call-outcome-dialog.tsx:42,51,121`); call center "Live calls"/"Missed calls" rows have no Log outcome / Call back actions (`call-center/page.tsx:104-145`); inbound popup offers "Quick Create Lead", "Assign to Me", "Add Activity", "Open Timeline" but **no Log outcome** (`providers/inbound-call-popup-provider.tsx:125-165`).
- User experiences: after 60 calls a day the counsellor logs outcomes against the record, not the call; recordings and outcomes don't line up; missed calls need manual dialling.
- Change: click-to-call returns the call id; when the call ends open Log outcome prefilled; "Call back" and "Log outcome" on call rows and in the popup.
- Effort: M.

**UX-51 · Medium · Call center shows raw values and has no skeleton**

> **14 Dec recheck: VERIFY.** Current call-center empty/error/raw-value/loading states need real fixture coverage; not newly closed. Next: UI-06 in the consolidated plan.

- Evidence: `call-center/page.tsx:130` `{call.direction} · {call.status}` (e.g. "OUTBOUND · NO_ANSWER"); "Unlinked" label (`:95`); `<h3 className="font-bold">` card titles vs `font-semibold` elsewhere; "Agent Availability" and "On Break" Title Case (`:90,263`); loading is plain text "Loading the call center…" (`:550`); error "Workspace data is unavailable." (`:553`).
- Effort: S.

**UX-52 · Medium · Inbound-call popup copy and semantics**

> **14 Dec recheck: PARTIAL.** Inbound popup now has outcome actions tied to active call; role/mobile/copy acceptance remains. Next: UI-06 in the consolidated plan.

- Evidence: raw status badge `{lead.status}` → "NEW" (`inbound-call-popup-provider.tsx:147`); Title Case buttons (`:133,153`), "No matching Lead found", "Recommended Next Actions" (`:180`); `<Link><Button>` nests interactive elements ("Open Timeline").
- Effort: S.

**UX-53 · Low · Availability toggle defaults to Offline silently and shows colour only on phones**

> **14 Dec recheck: VERIFY.** Availability loading/error/offline semantics need provider-independent interaction checks. Next: UI-06 in the consolidated plan.

- Evidence: `components/layout/agent-availability-toggle.tsx:32-35,57-59` (fetch failure leaves "OFFLINE"; label hidden below md).
- Effort: S.

### 2.15 Cases

**UX-54 · Medium · Case record is a one-off layout (U15/H4) with Title Case and unlabeled fields**

> **14 Dec recheck: PARTIAL.** Case options/contextual creation improved; detail remains a separate header/history pattern. Next: UI-15 in the consolidated plan.

- Evidence: hand header (`cases/[id]/page.tsx:236-241`); uppercase section labels (`:382,391,401`); "View Lead", "View Opportunity" links (`:392-393`) instead of names; reassign dialog `<Label>New Owner</Label>` / `<Label>Reason</Label>` without `htmlFor` (`:539,548`); no type/queue editing; comment box "Post" for both public reply and internal note — easy to send an internal remark to the requester (`:440-452`); attachments can't be removed; "Loading..." in communication history.
- Change: shared record header with quick actions (Reply, Internal note, Assign, Change status), separate "Reply to requester" vs "Internal note" tabs with distinct button labels, requester linked to lead name.
- Effort: M.

**UX-55 · Medium · Cases list: no owner filter, no sort, no bulk, no phone cards, filters not in URL**

> **14 Dec recheck: OPEN.** Case DataTable still lacks core mobileCard/selection/sort/owner-filter parity and URL filter restoration. Next: UI-12 in the consolidated plan.

- Evidence: `cases/page.tsx:55-58,219-245,248-272`; Subject has no required marker (`:290`); case dialog from the list can't link a lead.
- Effort: M.

### 2.16 Applications (education core)

**UX-56 · High · Application record is a read-only stub disconnected from the student**

> **14 Dec recheck: PARTIAL.** Application links/contact/stage/history are no longer a disconnected stub; full workflow acceptance remains. Next: UI-08 in the consolidated plan.

- Evidence: `applications/[id]/page.tsx:33-87` — plain "Loading application…" text, "Back to applications" full-width button, details list without links to lead or opportunity, no owner change, no call/WhatsApp, no notes/activity, no documents summary at the top (eligibility/workflow are below the fold), "No stage history yet." unstyled.
- User experiences: counsellors spend most of the admissions season inside applications (documents, fee, offer). They can't contact the applicant or see the conversation from here.
- Change: use the record shell (header with stage, owner, Call/WhatsApp/Email, links to lead and opportunity; tabs: Checklist & documents, Activity, Stage history, History).
- Effort: M.

**UX-57 · Low · Application form copy**

> **14 Dec recheck: VERIFY.** Current application form wording must be checked across all stage/type states. Next: UI-21 in the consolidated plan.

- Evidence: `applications/page.tsx` "Search Lead names" (`:317`), "Applicant (Lead)" (`:329`), "Applicant unavailable" (`:161`).
- Effort: S.

### 2.17 Approvals

**UX-58 · Medium · "Review" links don't open the item; reassignment approvals aren't here**

> **14 Dec recheck: PARTIAL.** New Communications approvals are active work; generic approval deep links/reassignment still need role tests. Next: UI-14 in the consolidated plan.

- Evidence: `approvals/page.tsx:32-39` — Campaign → `/dashboard/marketing` (not `?campaignId=`), Template → `/dashboard/settings/integrations?section=messaging` (non-admins can't open Settings), Payout → `/dashboard/payouts` (admins only in nav); ownership reassignments that "sent for approval" (`owner-control.tsx:36`) are reviewed only in Settings › Security › Approvals (`settings/security/approvals/page.tsx:81`).
- User experiences: a team lead who isn't an admin approves blind or hits a dead end; a rep's reassignment waits in an inbox their manager can't see.
- Change: deep links to the exact item; include reassignment approvals for designated approvers.
- Effort: M.

### 2.18 Notifications

**UX-59 · Low · Unread count and keyboard use in the bell**

> **14 Dec recheck: PARTIAL.** Unread count is in the bell accessible name; notification-item keyboard/dropdown semantics still need acceptance. Next: UI-11 in the consolidated plan.

- Evidence: page's "Unread" tab counts only loaded rows (first 50) (`notifications/page.tsx:79,107`); bell panel puts plain buttons inside a Radix `DropdownMenu` so arrow-key navigation doesn't reach them (`components/layout/notification-bell.tsx:67-102`); fixed `w-[360px]` overflows 320px phones; no link to notification preferences from either.
- Effort: S.

### 2.19 Forms & public pages

**UX-60 · Medium · Public form inputs aren't mobile-friendly**

> **14 Dec recheck: PARTIAL.** Public PhoneInput exists; all remaining email/autocomplete/mobile field semantics need coverage. Next: UI-19 in the consolidated plan.

- Evidence: `components/forms/public-form-renderer.tsx:446-454` — PHONE renders `type="text"` (no `tel`, no `inputMode`), no `autoComplete` for name/email/phone; default labels "Tab 1"/"Section 1" (`:62-63`) can leak if a form has none.
- User experiences: students fill enquiry forms on phones — no numeric keypad, no autofill → drop-offs.
- Effort: S.

**UX-61 · Medium · Public form and unsubscribe page don't show the institution**

> **14 Dec recheck: OPEN.** No unified tenant-brand resolver/editor for public forms/login/workspace. Next: UI-01 in the consolidated plan.

- Evidence: public form shows form name + "Powered by Unnatify" (`components/forms/public-form-page.tsx:26-32`), no workspace logo/name, no privacy/consent line; unsubscribe page doesn't say which organisation (`app/unsubscribe/[outboxId]/page.tsx:52-58`) and lower-cases channel names ("whatsapp messages", "sms").
- Change: workspace logo/name and privacy link on public pages; proper channel names.
- Effort: S–M.

**UX-62 · Polish · Form builder palette labels Title Case**

> **14 Dec recheck: OPEN.** Builder palette wording remains part of copy pass; do not relabel stored field types. Next: UI-21 in the consolidated plan.

- Evidence: `components/forms/form-editor.tsx:178-187` ("Short Text", "Long Text", "Radio Buttons", "Hidden Field").
- Effort: S.

### 2.20 Account / profile / preferences

**UX-63 · High · Personal "Currency" setting relabels amounts without converting them**

> **14 Dec recheck: DONE-SOURCE.** Personal currency override is removed from active preferences; GeneralSettingsProvider uses tenant currency. Next: UI-18 in the consolidated plan.

- Evidence: `components/account/personal-preferences.tsx:222-229` (Currency override); `providers/general-settings-provider.tsx:29` puts `currencyOverride` into display settings; `lib/display/format.ts:9-34` formats every amount with that currency — no conversion.
- User experiences: a user who picks USD sees a ₹5,00,000 fee as "$500,000" on every opportunity, report and dashboard — wrong numbers presented as fact.
- Change: remove the personal currency override (keep number format), or show amounts in their stored currency.
- Effort: S.

**UX-64 · Low · Profile page copy and error wiring**

> **14 Dec recheck: PARTIAL.** Phone profile input and save flow exist; copy/field error wiring still need account-role acceptance. Next: UI-14 in the consolidated plan.

- Evidence: "unless an admin sets a User-Agent Mapping" (`app/dashboard/account/page.tsx:52`); phone validation error uses `profile-name-error` id and the catch says "Your name couldn't be saved." (`:42,60`).
- Effort: S.

### 2.21 Auth pages

**UX-65 · Low · Sign in / Log in / Log out wording and two-factor naming**

> **14 Dec recheck: VERIFY.** Authentication wording/2FA terms need multi-state acceptance, including invitation and forced change. Next: UI-21 in the consolidated plan.

- Evidence: login subtitle "Log in to your account to continue", button "Sign in" (`app/login/page.tsx:191,339`); account menu "Log out" (`header.tsx:215`); toast "Password changed and logged in" (`:163`); "Two-factor authentication" (login `:185`), "Two-factor sign-in" (account `account/page.tsx:73`), "Two-step verification" (tab title `lib/page-titles.ts:51`). Login field errors aren't linked with `aria-describedby` (`login/page.tsx:277-280,318-320`). Login card style (rounded-3xl, bold 56px buttons) differs from forgot-password (`forgot-password/page.tsx:41-66`).
- Effort: S.

---

### 2.22 Mobile / responsive

**UX-66 · High · On phones, list cards are view-only: no call, no complete, no select**

> **14 Dec recheck: OPEN.** DataTable mobile branch uses whole-card button without desktop selection/actions. Next: UI-06 in the consolidated plan.

- Evidence: `components/ui/data-table.tsx:476-485` renders each `mobileCard` inside one `<button>` that opens the row; `rowActions`, row selection and the status select are not rendered on cards (density/columns are hidden too, `:339,367`). Leads card shows the phone as text only (`leads/page.tsx:460-470`); Tasks card has no complete tick (`tasks/page.tsx:743-753`) — the desktop list has one (`:560-575`).
- User experiences: a counsellor on the move can't tap-to-call from the lead list, can't tick off a task, can't bulk-assign — every action costs an extra screen.
- Change: allow a trailing action slot on cards (Call on leads, complete on tasks, overflow menu), and long-press to select.
- Effort: M.

**UX-67 · Medium · Lists without phone cards (M1/U11)** — Cases, Lists, List detail, Views, Form submissions, Exports (8-column table), Marketing campaigns, Reports sections, Voice-bot tables. Effort M.

> **14 Dec recheck: PARTIAL.** Applications now have mobileCard; Cases/lists/views/submissions still require responsive workflow work. Next: UI-12 in the consolidated plan.


**UX-68 · Low · Notification panel and some popovers have fixed widths**

> **14 Dec recheck: VERIFY.** Notification fixed width exists, but collision sizing must be exercised before claiming overflow. Next: UI-12 in the consolidated plan.

- Evidence: bell `w-[360px]` (`notification-bell.tsx:67`), export popover `w-[340px]` (`queue-export-button.tsx` PopoverContent). Overflow on 320px devices.
- Effort: S.

### 2.23 Accessibility roll-up (new, beyond the prior A-items)

**UX-69 · Medium · Record tabs aren't tabs**

> **14 Dec recheck: OPEN.** WorkspaceTabs uses role group/aria-pressed rather than a linked tab/panel pattern. Next: UI-11 in the consolidated plan.

- Evidence: `components/detail-shell/workspace-tabs.tsx:26-32` — `role="group"` of `aria-pressed` buttons; no `tablist/tab/tabpanel`, no arrow keys, while page-level `PageTabs` does it properly (`page-tabs.tsx:31-49`).
- Effort: S.

**UX-70 · Low · Nested interactive elements**

> **14 Dec recheck: PARTIAL.** Some nested triggers were fixed (create-lead Slot); current mobile-card interactive children still need audit. Next: UI-11 in the consolidated plan.

- Evidence: inbound popup `<Link><Button>` ("Open Timeline", `inbound-call-popup-provider.tsx:156-161`); marketing campaign cards are `role="button"` divs containing a favourite `<Button>` (`marketing/page.tsx:330-354`).
- Effort: S.

**UX-71 · Low · Native `window.confirm` in two places**

> **14 Dec recheck: OPEN.** Actual window.confirm remains in editor-dismiss and AI navigation guards; custom confirm calls are not native dialogs. Next: UI-21 in the consolidated plan.

- Evidence: `components/ai/ai-assistant-panel.tsx:90`, `hooks/use-editor-dismiss-guard.ts:15` — unstyled, inconsistent with the app's confirm dialog.
- Effort: S.

**UX-72 · Low · Loading states announced as plain text in several places**

> **14 Dec recheck: PARTIAL.** Some application/option loaders use role=status; consistent announcements/skeletons across modules not complete. Next: UI-11 in the consolidated plan.

- Evidence: call center (`call-center/page.tsx:550`), application (`applications/[id]/page.tsx:41`), record preview (`record-preview.tsx:84`), unsubscribe / case survey ("Loading...", `case-survey/[id]/page.tsx:52`), case communication history.
- Effort: S.

### 2.24 Education-specific gaps (counsellor lens)

**UX-73 · High · A student lead has one phone and one email; no parent/guardian contact**

> **14 Dec recheck: VERIFY.** Guardian/minor model is a later product/privacy dependency, not an assumed universal CRM field. Next: UI-23 in the consolidated plan.

- Evidence: built-in lead fields name/email/phone/company/source/status (`lib/server/metadata.ts:14-19`); lead type has no guardian/alternate phone (`types/leads.ts`, no match for guardian/parent/alternate). The record's Contact card shows one email and one phone (`leads/[id]/page.tsx:262-279`).
- User experiences: in Indian admissions the parent is often the decision-maker and the number that answers. Counsellors keep the parent's number in a note or a custom text field, which can't be clicked to call/WhatsApp, isn't searchable by phone, and isn't de-duplicated.
- Change: "Contacts" on a lead (student, father, mother, guardian) each with phone/WhatsApp/email and a call button; search and dedupe over all of them.
- Effort: L.

**UX-74 · Medium · "Company" is the wrong word for a student lead**

> **14 Dec recheck: VERIFY.** Configurable institution terminology needs a tenant/product decision; no global Company rename approved. Next: UI-23 in the consolidated plan.

- Evidence: Company is a fixed field shown in list (under the name), form, contact card, key facts, search (`leads/columns.tsx:122`, `metadata.ts:17`, `leads/[id]/page.tsx:287`). Workspaces can't rename built-in fields.
- Change: let workspaces relabel/hide built-in fields (e.g. "School / college", or hide), or an "education" field preset (course of interest, intake, city, 12th %).
- Effort: M.

**UX-75 · Medium · No "course / programme of interest" on the lead to drive the application**

> **14 Dec recheck: PARTIAL.** Applications use actual catalog selections; universal lead course preference is not established. Next: UI-23 in the consolidated plan.

- Evidence: applications need a program (`applications/page.tsx:336`), opportunities a type; the lead has no program field, so the counsellor re-picks it at every step (C5).
- Effort: M.

### 2.25 Copy — remaining Polish items

**UX-76 · Polish · Create vs New verbs** — "Create lead", "Create task", "Create bot", "Create opportunity" vs "New case" (`cases/page.tsx:216`), "New campaign" (`marketing/page.tsx:265`), "New report" (`reports/page.tsx:68`), "New form", "New application", "New lead list". Design standard says "Create record" (`27_UI_DESIGN_STANDARD.md:125,217`). Effort S.

> **14 Dec recheck: OPEN.** Create/New/Save variants persist across module headers/dialogs. Next: UI-21 in the consolidated plan.


**UX-77 · Polish · Three-dot ellipses and ASCII "--"** — "Saving...", "Queuing...", "Posting...", "Submitting...", "Loading..." alongside "Searching…"; "--" in 8 user strings (N14). Effort S.

> **14 Dec recheck: OPEN.** ASCII ellipses/dashes and internal/raw copy persist; contextual copy pass remains. Next: UI-21 in the consolidated plan.


---

## 3. Copy / terminology inconsistencies

| Concept | Variants found | Where | Recommend |
|---|---|---|---|
| Marketing module | Campaigns / Marketing / Journeys | nav `NavigationDrawer.tsx:141`, tab title `lib/page-titles.ts:21`, page `marketing/page.tsx:266` | "Campaigns" (journeys as a tab) |
| Lead lists | Lists / Lead Lists / lead list | nav, `lists/page.tsx:230,289` | "Lists" |
| Saved views | Views / Smart Views / Smart View | nav, `views/page.tsx:412-438,585` | "Views" |
| Approvals | Approvals (My work) / Approvals (Settings) | `approvals/page.tsx:102`, `lib/settings-pages.ts:54` | "Approvals" / "Admin approvals" |
| Recommendations | Next best action / Recommended next actions / Recommended Next Actions | `leads/columns.tsx:211`, `tasks/page.tsx` NBA title, inbound popup `:180` | "Recommended actions" |
| Opportunity money | Value / Amount | list/detail vs form (`metadata.ts:32`) | "Value" |
| Close date | Close date / Expected Close Date | detail vs form (`metadata.ts:35`) | "Expected close date" |
| Lead name | Name / Lead Name / Untitled Lead / Unnamed lead | `columns.tsx:120`, `metadata.ts:14`, `lists/[id]/page.tsx:181,189` | "Name", "Unnamed lead" |
| Two-factor | Two-factor authentication / Two-factor sign-in / Two-step verification | login, account, page-titles | "Two-step verification" |
| Sign in | Sign in / Log in / Log out / logged in | login `:191,339`, header `:215` | "Sign in / Sign out" |
| Favourites | Favorites / favorites / Favorite (button) vs "colour" UK | search `:312`, record menus, marketing | pick UK: "Favourites" |
| Automations | step / node | builder toasts `use-automation-builder.tsx:392,441` | "step" |
| Empty value | — / - / "None yet" / "No due date" | lists use "-" (`lists/[id]/page.tsx:221,229`, exports `:123`) | "—" |
| Errors | Failed to… (152) / Couldn't… (191) | across app | "Couldn't …" |
| Success | "lead saved successfully" / "Task created" / "Profile saved" | `DynamicFormRenderer.tsx:192` | "<Thing> created/saved" |
| Raw enums on screen | NEW, MEDIUM, OUTBOUND · NO_ANSWER, EMAIL · BROADCAST, LEADS (export module), PENDING_APPROVAL | lead form, opp form, call center `:130`, marketing, exports `:262`, inbound popup `:147` | always map through `statusDisplay` |
| Section headers | Title Case ("Campaign List", "Agent Availability", "Grain History", "Version History", "Publish Version", "Primary Contact", "Full Details", "Quick Create Lead", "Assign to Me", "Short Text") | various | sentence case |

## 4. Dead ends & broken links

1. **Lead preview "Edit" button does nothing** — `components/common/record-preview.tsx:111-114` (no handler).
2. **Approvals "Review" for templates** → `/dashboard/settings/integrations?section=messaging` — Settings is admin-only, so approvers who aren't admins hit "can't see" (`approvals/page.tsx:35`). Campaign/payout "Review" open the list, not the item (`:33-34`).
3. **Lead "More" item "Log call outcome"** is defined but only when hidden (`leads/[id]/page.tsx:215`) — dead label.
4. **Onboarding "Add or import your leads"** → Leads page with no import (`onboarding-readiness-postgres.ts:73`).
5. **Onboarding "Connect a communication channel"** → Integrations page section, not the channel setup (`:89`).
6. **Unused components that look like features**: `components/data/import-dialog.tsx`, `components/common/notes-panel.tsx`, `app/dashboard/leads/lead-quick-view.tsx`, `components/leads/custom-fields-card.tsx`, `components/bulk-actions/bulk-update-status-dialog.tsx` (all imported nowhere).
7. **Record Back with no history** (opened from a notification e-mail / new tab) does nothing useful (`router.back()`, U17).
8. **Opportunity create from a lead outside the newest 100** shows "Select a lead" although the lead is set (`opportunity-form.tsx:84,115-122`).
9. **Smart list / automation / form-placement status filters** offer QUALIFIED/CONTACTED etc. that may not exist in the workspace (UX-46) → silent empty results.
10. **Reassignment "sent for approval"** has no place in the end-user Approvals inbox (UX-58).
11. **Public form "File upload fields are not supported in this hosted form yet."** shown to applicants for legacy FILE fields (`public-form-renderer.tsx:434-437`) — the palette no longer offers FILE, but old forms may still show it.

## 5. What's already good

- Lead status change inline with **Undo** in list and record (`leads/page.tsx:191-216`, `leads/[id]/page.tsx:146-173`); task complete with Undo and optimistic update (`my-day.tsx:123-151`).
- Stage path with mandatory won/lost reason and Undo for open stages (`opportunities/[id]/page.tsx:134-175`).
- Strong destructive-action confirmations: typed confirmation above 25 records (`leads/page.tsx:263-270`); launch confirm with recipient count (`marketing/page.tsx:170-206`).
- Search by phone digits ("+91 90000 00601" finds "+919000000601") and record-access scoping (`lib/server/crm.ts:2517-2522`).
- My day: honest totals, "View all" links pre-filtered, module-gated cards (`components/dashboard/my-day.tsx`).
- Search/quick-view/sort in the URL on main lists; record tab in the URL (`useUrlState`).
- First cell of every main list is a real link (middle-click works) (`leads/columns.tsx:114-121`).
- Unsaved-changes protection on record forms, task editor, form builder, automation builder, voice bots.
- Good error states with Retry and support reference ids (`lib/api.ts:126-136`).
- Public form error summary with jump-to-field and accessible required markers (`public-form-renderer.tsx:298-310,348-350`).
- Phone layouts: record bottom action bar, mobile cards on Leads/Opportunities/Tasks/Activities/Forms/Automations/Applications.
- Reduced motion, focus rings, `IconButton` with required labels, notification count in the bell's accessible name.
- Voice bot builder: readiness checklist with "Go to" links, confirmation before go-live, save-before-test prompt.

## 6. Counts

| Severity | Count |
|---|---|
| High | 14 (UX-1, 4, 5, 6, 11, 13, 27, 28, 37, 46, 56, 63, 66, 73) |
| Medium | 34 |
| Low | 24 |
| Polish | 5 |
| **Total new findings** | **77 IDs (UX-1 … UX-77)** |

Prior findings re-checked: 56 (U1–U20, N1–N17, C1–C11 except C4/C12 merged, H1–H5, A1–A8, F10, M1). **FIXED 6** (N3, N12, N17, C6, C9, A8-light) · **PARTLY 10** (U3, U4, U5, U9, N1, N7, N9, A5, F10, A8-dark) · **STILL OPEN 30** · **N/A 10** (Settings/platform/backend: U1, U2*, U8, U10, U14, U16, U19, C11, H3, H5). *U2 noted as still open from the end-user side.

## 7. Top 15 (ranked by user impact)

1. **UX-4 (High)** Email/WhatsApp from a record are `mailto:`/`wa.me` links — nothing sent through the CRM or logged; WhatsApp is the counsellor's main channel.
2. **UX-73 (High)** One phone/email per lead; no parent/guardian contacts — the parent's number lives in notes.
3. **UX-6 (High)** No Applications/Cases on the lead; can't start an application from the lead; application doesn't link back (N6/C4/C5).
4. **UX-56 (High)** Application record is a read-only stub — no call/WhatsApp, no activity, no links.
5. **UX-28 (High)** No duplicate warning while creating a lead (C7) — same student created from 3 sources.
6. **UX-27 (High)** Lead form: Status is a text box with "NEW", no email/phone inputs, no owner (N1).
7. **UX-11 (High)** Call outcomes not tied to the call; no prompt at hang-up; missed calls have no Call back (C3).
8. **UX-5 (High)** Timeline lacks tasks/messages and nothing can be edited or deleted (API supports it).
9. **UX-1 (High)** Lists forget drawer filters and page on Back.
10. **UX-37 (High)** Opportunity form lead dropdown = newest 100 leads, no search (C2).
11. **UX-63 (High)** Personal currency setting relabels amounts without conversion (₹ shown as $).
12. **UX-46 (High)** Hard-coded lead statuses in smart lists, automations, forms, report builder.
13. **UX-13 (High)** Search misses application/case numbers and opportunities by student name; no "See all".
14. **UX-66 (High)** Phone list cards are view-only (no call, no complete, no select).
15. **UX-16 / UX-12 (Medium)** Follow-up task only Today/Tomorrow/Week at 5 pm; phone bottom bar Call bypasses click-to-call and lacks Task/WhatsApp.

## 8. Current revalidation matrix — 14 December 2026

| ID | Current status | Current evidence / remaining outcome | Next package |
|---|---|---|---|
| UX-1 | **PARTIAL** | Query/quick-view/sort persist; detailed filters and page remain local state. | UI-04 |
| UX-2 | **OPEN** | Nav/page/tab terminology still differs (Lists/Lead Lists, Views/Smart Views). | UI-14 |
| UX-3 | **OPEN** | Your exports exists; header account menu still has no export-history entry. | UI-14 |
| UX-4 | **IN PROGRESS** | Existing contact anchors are still external; new Communications send/history work is owned by P2/P3. | UI-06 |
| UX-5 | **PARTIAL** | Record feed/history coverage expanded; note/allowed activity correction controls remain absent there. | UI-09 |
| UX-6 | **PARTIAL** | Start application/Create case and application back-links exist; lead tabs still lack related Cases/Applications. | UI-08 |
| UX-7 | **PARTIAL** | Share and existing record menus exist; merge/delete/follow policies need coherent record exposure. | UI-09 |
| UX-8 | **OPEN** | Lead/opportunity record Back still calls router.back without direct-entry fallback. | UI-04 |
| UX-9 | **PARTIAL** | Personal pinning exists; options still omit several destinations; group persistence needs verification. | UI-14 |
| UX-10 | **VERIFY** | Partner wording needs real partner-role acceptance; do not infer from admin fixtures. | UI-21 |
| UX-11 | **PARTIAL** | ActiveCallProvider now tracks callLogId and prompts outcome; independent manual record logging still needs verification. | UI-06 |
| UX-12 | **OPEN** | Header quick actions hide below md; bottom bar does not inherit all of them. | UI-06 |
| UX-13 | **PARTIAL** | Lead phone matching exists in global search; entity breadth, opportunity matching and see-all remain limited. | UI-07 |
| UX-14 | **PARTIAL** | Case/Application creation is added; complete go-to/search coverage is not established. | UI-07 |
| UX-15 | **OPEN** | Header Create Task still pushes the task destination rather than an in-context dialog. | UI-16 |
| UX-16 | **OPEN** | Record composer still offers restricted due presets; richer owner/date flow remains work. | UI-16 |
| UX-17 | **PARTIAL** | Extra cmdk filtering is disabled; global search DialogTitle is still absent in the inspected source. | UI-07 |
| UX-18 | **VERIFY** | Task and activity queues need a deliberate combined workflow; not certified by source inventory. | UI-13 |
| UX-19 | **VERIFY** | Greeting/workspace-time consistency not newly reproduced; keep a timezone acceptance case. | UI-13 |
| UX-20 | **OPEN** | Onboarding pipeline readiness still tests OpportunityType count rather than meaningful configuration. | UI-13 |
| UX-21 | **OPEN** | ImportDialog has no active list import entry in inspected leads/opportunities pages. | UI-14 |
| UX-22 | **PARTIAL** | Desktop menus exist; mobile cards do not inherit desktop row actions/selection. | UI-06 |
| UX-23 | **VERIFY** | Validate the current combined-create label with its actual workflow before renaming. | UI-21 |
| UX-24 | **DONE-SOURCE** | Current bulk assignment handles try/catch/finally and reports errors; old no-handler complaint is obsolete. | UI-04 |
| UX-25 | **VERIFY** | Filtered totals versus workspace total needs a populated/filtered count acceptance test. | UI-21 |
| UX-26 | **VERIFY** | Builder field labels need metadata-aware review; raw keys alone are not proof of visible copy. | UI-05 |
| UX-27 | **PARTIAL** | Shared PhoneInput and null blank numbers exist; lead Status/Email metadata remain free-text TEXT. | UI-05 |
| UX-28 | **OPEN** | No live duplicate-preview integration demonstrated in active LeadForm/DynamicFormRenderer. | UI-05 |
| UX-29 | **VERIFY** | Choose/test post-create open/stay behaviour; do not impose a new navigation preference silently. | UI-05 |
| UX-30 | **OPEN** | Active dynamic form still uses Lead Name/General Information and mixed Save/create wording. | UI-21 |
| UX-31 | **PARTIAL** | CustomFieldList renders values; inline editing and duplicate facts remain incomplete. | UI-09 |
| UX-32 | **OPEN** | Lead linked-opportunity load still needs explicit totals/pagination instead of an unexplained cap. | UI-08 |
| UX-33 | **OPEN** | Contact WhatsApp anchor contains a size-4 icon without an explicit padded target; measure spacing/equivalent action. | UI-06 |
| UX-34 | **SUPERSEDED** | Old lead-quick-view.tsx is deleted; current RecordPreview/list edit actions need their own acceptance. | UI-06 |
| UX-35 | **VERIFY** | Owner policy must be checked with actual roles; do not unify unlike permissions cosmetically. | UI-15 |
| UX-36 | **OPEN** | Record note composer remains plain text without a mention-picker flow. | UI-09 |
| UX-37 | **DONE-SOURCE** | OpportunityForm now mounts RecordPicker instead of preloading 100 leads. | UI-07 |
| UX-38 | **PARTIAL** | Lead picker/type/stage controls improved; metadata still presents raw priority/text/value terminology. | UI-05 |
| UX-39 | **VERIFY** | Touch/keyboard Kanban affordances require an exercised populated board, not source assumptions. | UI-12 |
| UX-40 | **VERIFY** | Bulk stage and per-row stage acceptance must be exercised on the current list/permission set. | UI-06 |
| UX-41 | **OPEN** | Full task editor remains long; progressive disclosure and quick/full entry need harmonising. | UI-16 |
| UX-42 | **VERIFY** | Current calendar-lane presentation is an enhancement/label question, not a failed month calendar. | UI-16 |
| UX-43 | **VERIFY** | Test direct record navigation versus preview consistently across task-related links. | UI-16 |
| UX-44 | **OPEN** | Active feed exposes no permitted activity edit entry; unsupported deletion must not be invented. | UI-09 |
| UX-45 | **OPEN** | Activity fallback metadata still has Activity Type/General Information/Due At and date-only type. | UI-21 |
| UX-46 | **PARTIAL** | Smart-view field definitions now accept workspace status options; verify every builder consumer, not one dropdown. | UI-05 |
| UX-47 | **OPEN** | Lists renders Lead Lists with mixed Title Case and a separate presentation. | UI-21 |
| UX-48 | **OPEN** | Browser-local presets and separate saved views remain; no unified view switcher on core lists demonstrated. | UI-04 |
| UX-49 | **VERIFY** | Report library tab/filter return behaviour and export-list affordance need current interaction acceptance. | UI-18 |
| UX-50 | **IN PROGRESS** | Legacy marketing page remains; P3 campaign/template/audience/scheduling work is actively landing locally. | UI-20 |
| UX-51 | **VERIFY** | Current call-center empty/error/raw-value/loading states need real fixture coverage; not newly closed. | UI-06 |
| UX-52 | **PARTIAL** | Inbound popup now has outcome actions tied to active call; role/mobile/copy acceptance remains. | UI-06 |
| UX-53 | **VERIFY** | Availability loading/error/offline semantics need provider-independent interaction checks. | UI-06 |
| UX-54 | **PARTIAL** | Case options/contextual creation improved; detail remains a separate header/history pattern. | UI-15 |
| UX-55 | **OPEN** | Case DataTable still lacks core mobileCard/selection/sort/owner-filter parity and URL filter restoration. | UI-12 |
| UX-56 | **PARTIAL** | Application links/contact/stage/history are no longer a disconnected stub; full workflow acceptance remains. | UI-08 |
| UX-57 | **VERIFY** | Current application form wording must be checked across all stage/type states. | UI-21 |
| UX-58 | **PARTIAL** | New Communications approvals are active work; generic approval deep links/reassignment still need role tests. | UI-14 |
| UX-59 | **PARTIAL** | Unread count is in the bell accessible name; notification-item keyboard/dropdown semantics still need acceptance. | UI-11 |
| UX-60 | **PARTIAL** | Public PhoneInput exists; all remaining email/autocomplete/mobile field semantics need coverage. | UI-19 |
| UX-61 | **OPEN** | No unified tenant-brand resolver/editor for public forms/login/workspace. | UI-01 |
| UX-62 | **OPEN** | Builder palette wording remains part of copy pass; do not relabel stored field types. | UI-21 |
| UX-63 | **DONE-SOURCE** | Personal currency override is removed from active preferences; GeneralSettingsProvider uses tenant currency. | UI-18 |
| UX-64 | **PARTIAL** | Phone profile input and save flow exist; copy/field error wiring still need account-role acceptance. | UI-14 |
| UX-65 | **VERIFY** | Authentication wording/2FA terms need multi-state acceptance, including invitation and forced change. | UI-21 |
| UX-66 | **OPEN** | DataTable mobile branch uses whole-card button without desktop selection/actions. | UI-06 |
| UX-67 | **PARTIAL** | Applications now have mobileCard; Cases/lists/views/submissions still require responsive workflow work. | UI-12 |
| UX-68 | **VERIFY** | Notification fixed width exists, but collision sizing must be exercised before claiming overflow. | UI-12 |
| UX-69 | **OPEN** | WorkspaceTabs uses role group/aria-pressed rather than a linked tab/panel pattern. | UI-11 |
| UX-70 | **PARTIAL** | Some nested triggers were fixed (create-lead Slot); current mobile-card interactive children still need audit. | UI-11 |
| UX-71 | **OPEN** | Actual window.confirm remains in editor-dismiss and AI navigation guards; custom confirm calls are not native dialogs. | UI-21 |
| UX-72 | **PARTIAL** | Some application/option loaders use role=status; consistent announcements/skeletons across modules not complete. | UI-11 |
| UX-73 | **VERIFY** | Guardian/minor model is a later product/privacy dependency, not an assumed universal CRM field. | UI-23 |
| UX-74 | **VERIFY** | Configurable institution terminology needs a tenant/product decision; no global Company rename approved. | UI-23 |
| UX-75 | **PARTIAL** | Applications use actual catalog selections; universal lead course preference is not established. | UI-23 |
| UX-76 | **OPEN** | Create/New/Save variants persist across module headers/dialogs. | UI-21 |
| UX-77 | **OPEN** | ASCII ellipses/dashes and internal/raw copy persist; contextual copy pass remains. | UI-21 |
