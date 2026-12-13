# 04 · End-user UX audit (core CRM) — 2026-12-03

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
| U1 | N/A (Settings) | not re-checked here |
| U2 | STILL OPEN (as seen from end-user side) | `app/dashboard/settings/integrations/` still one page with `section-*.tsx`; approvals inbox links to `/dashboard/settings/integrations?section=messaging` (`app/dashboard/approvals/page.tsx:35`) |
| U3 | PARTLY | Bottom bar "More" now lists the record menu (`leads/[id]/page.tsx:399-408`), but **Add task, AI assistant and Forms** (quick actions, `:245-248`) are still unreachable below `md` because `DetailPageHeader` hides quickActions (`components/detail-shell/detail-page-header.tsx:70`). |
| U4 | PARTLY | One log entry point now ("Log call" when telephony on, "Log other activity" in More: `leads/[id]/page.tsx:207-215`). **No Upcoming-tasks strip**; feed still activities+notes only (`components/detail-shell/record-activity-feed.tsx:64-66,94`). Dead label "Log call outcome" at `:215` (item is hidden whenever telephony is off). |
| U5 | PARTLY | Custom fields now render read-only (`CustomFieldList`, `leads/[id]/page.tsx:336`, `opportunities/[id]/page.tsx:334`); **not inline-editable**; Company/Source/Created still duplicated between Key facts (`:283-290`) and Details (`:322-335`). |
| U6 | STILL OPEN | Button still "Customize" (`components/dashboard/dashboard-manager.tsx:568`); "Add widgets from a template" `<details>` (`:574`) and "Saved layouts" bar (`:703`) still separate; "Publish Version" Title Case (`:632`). |
| U7 | STILL OPEN | Clickable boxes, no search/filter (`app/dashboard/marketing/page.tsx:330-370`); all four actions regardless of status (`:405-418`); raw `campaign.channel · campaign.campaignType`, raw status `replaceAll("_"," ")`; uppercase KPI labels (`:279`); Title Case "Campaign List", "Campaign Actions", "Sender Identities", "Suppression List", "Recent Delivery Queue". |
| U8 | N/A (Settings) | |
| U9 | PARTLY | Stage path exists and is the stage control (`components/opportunities/stage-path.tsx`), header stage is a read-only badge (`opportunities/[id]/page.tsx:230`) — acceptable. **WhatsApp for the contact still missing on opportunity** (`:273-285`). |
| U10 | N/A (Settings) | |
| U11 | STILL OPEN | No `mobileCard` on Cases, Lists, List detail, Views, form submissions; Exports and marketing use hand tables (`app/dashboard/exports/page.tsx:231-241`). |
| U12 | STILL OPEN | Hard-coded ₹: `app/dashboard/my-points/page.tsx:186`, `components/payouts/partner-payouts.tsx:438,499,573,593`, `components/payouts/payout-actions.tsx:265`. |
| U13 | STILL OPEN | `uppercase tracking` labels in 14 non-settings files incl. `cases/[id]/page.tsx:382,391,401`, `marketing/page.tsx:279`, `components/common/record-preview.tsx:97,105`, `components/forms/submissions-table.tsx`, `components/scoring/predictive-score.tsx`, `components/payouts/partner-payouts.tsx`. |
| U14 | N/A (platform admin) | |
| U15 | STILL OPEN | Views page custom H1 "Smart Views" (`app/dashboard/views/page.tsx:585`) while nav says "Views"; case header hand-made (`cases/[id]/page.tsx:236-241`), no quick actions, no phone action bar. |
| U16 | N/A (Settings) | |
| U17 | STILL OPEN | Lead/opportunity Back = `router.back()` (`leads/[id]/page.tsx:236`, `opportunities/[id]/page.tsx:226`) — a record opened from a notification e-mail / new tab goes nowhere. (Case detail correctly pushes `/dashboard/cases`.) |
| U18 | STILL OPEN | Settings page still titled "Approvals" (`lib/settings-pages.ts:54`, `settings/security/approvals/page.tsx:81`). |
| U19 | N/A (Settings) | |
| U20 | STILL OPEN | Reports sections still hand `<Table>`s: `reports/_components/metrics-section.tsx`, `calculated-metrics-section.tsx`, `segment-comparison-section.tsx`, `inbuilt-reports-section.tsx`, `custom-report-builder.tsx`, `report-annotations-section.tsx`. |

### Part B §7.5 (N1–N17)

| ID | Status | Evidence |
|---|---|---|
| N1 | PARTLY | Blank number → `null` now (`components/forms/dynamic-field.tsx:77`). Still: lead **Status is a free-text box pre-filled "NEW"**, Source free text, email/phone plain `TEXT` (`lib/server/metadata.ts:14-19`; `dynamic-field.tsx:43-58` renders `<Input>` with no `type`); opportunity **Priority is free text "MEDIUM"** (`metadata.ts:33`); required NUMBER uses `z.coerce.number()` so empty → 0 passes (`components/common/DynamicFormRenderer.tsx:78-79`). No owner field on create. |
| N2 | STILL OPEN | No Import on Leads/Opportunities (`leads/page.tsx:358-374`). `components/data/import-dialog.tsx` exists but is **imported nowhere** (dead). |
| N3 | FIXED (wave 1) | `lib/storage.ts` `userScopedKey` used by filter presets (`components/filters/advanced-filter-drawer.tsx:65`). |
| N4 | STILL OPEN | Filter drawer "Save filter" is still browser-local (`advanced-filter-drawer.tsx:62-77,165-170`); no Views switcher on Leads/Opportunities lists. |
| N5 / C12 | STILL OPEN | Search returns leads/opps/activities/tasks/partners, 8 each, no "See all" (`lib/server/crm.ts:2531-2534`); opportunities match **title only** (`:2524`); go-to commands only Views/Reports/Exports/Automations (`components/search/global-search.tsx:83,222-227`); Create menu has no Case/Application (`components/layout/header.tsx:133-145`). |
| N6 / C4 | STILL OPEN | Lead tabs: activity, details, opportunities, tasks, communications, scoring, history — **no Cases, no Applications** (`leads/[id]/page.tsx:57`). Application detail has no link to its lead/opportunity (`applications/[id]/page.tsx:49-57`). |
| N7 | PARTLY | Custom fields now optional columns + filters on Leads/Opps (`leads/page.tsx:225-228,398`). Cases/Applications still no selection, bulk or export (`cases/page.tsx:248-272`). |
| N8 | STILL OPEN | "Set up your first pipeline" done when any OpportunityType exists (seeded ⇒ ticked day one) (`lib/repositories/onboarding-readiness-postgres.ts:57-61`); messaging step → `/dashboard/settings/integrations` (`:85-90`); steps collapsed by default (`components/dashboard/onboarding-checklist-banner.tsx:26,65`); no workspace profile / statuses / assignment / modules steps. |
| N9 | PARTLY (end-user side) | Still on end-user screens: profile "unless an admin sets a User-Agent Mapping" (`app/dashboard/account/page.tsx:52`), "Workspace data is unavailable." (call center), "Node configuration updated"/"Node copied" toasts (`automations-v2/[id]/use-automation-builder.tsx:392,441`), external-push dialog shows raw JSON headers/body (`components/integrations/external-push-dialog.tsx:175-177`). |
| N10 | STILL OPEN | Nav "Campaigns" → page title "Campaigns"/tab title "Marketing" (`lib/page-titles.ts:21`) and journeys; nav "Lists" → page "Lead Lists" (`lists/page.tsx:230`); nav "Views" → "Smart Views"; two "Approvals"; "Audit Logs"/"Schema Status" in platform nav (`components/layout/NavigationDrawer.tsx:157-158`). |
| N11 | STILL OPEN | Account menu has Keyboard shortcuts, My account, Theme, Settings, Log out — **no Help / docs / what's new** (`header.tsx:175-216`). |
| N12 | FIXED (wave 1) | confirmations present in metrics sections. |
| N13 | STILL OPEN | Only `leads/page.tsx` registers list shortcuts (`:242-244`); none on other lists or records; header hard-codes "⌘K" (`header.tsx:115`) although `lib/keyboard-shortcuts.tsx:78-85` already has an `isMac()` helper. |
| N14 | STILL OPEN | `toast.success(\`${name} saved successfully\`)` → "lead saved successfully" (`DynamicFormRenderer.tsx:192`); 152 "Failed to…" vs 191 "Couldn't…" messages outside Settings; 8 user-facing strings with ASCII "--" (e.g. `components/exports/queue-export-button.tsx:139`, `components/tasks/related-tasks-panel.tsx:217`, `cases/[id]/page.tsx:113`). |
| N15 | STILL OPEN | Leads empty state "connect a form or integration" — no links (`leads/page.tsx:477-481`); marketing "No campaigns yet." with no button (`marketing/page.tsx:371`). |
| N16 | STILL OPEN | Application detail: plain "Loading application…" text and full-width "Back to applications" button (`applications/[id]/page.tsx:35-41`); numbering page lives at `/dashboard/applications/numbering`, not in the Settings index. |
| N17 | FIXED (wave 1) | No custom-objects section in `NavigationDrawer.tsx`. |

### Part B §7.6 (C1–C11)

| ID | Status | Evidence |
|---|---|---|
| C1 | STILL OPEN | `lib/contextual-defaults.ts:6-13` knows only lead/opportunity paths; Create › Opportunity on a lead page gets no `defaultLeadId` (`header.tsx:236-241`); no Case/Application in Create. Create › Activity on an opportunity page still leaves lead blank (only `opportunityId` passed, `header.tsx:247-248`). |
| C2 | STILL OPEN | Opportunity form lead **Select of the first 100 leads**, no search (`app/dashboard/opportunities/opportunity-form.tsx:84,115-122`). |
| C3 | STILL OPEN | Nothing passes `callLogId` to `LogCallOutcomeDialog` (only declared/used inside `components/telephony/log-call-outcome-dialog.tsx:42,51,121`); inbound popup has no Log outcome (`providers/inbound-call-popup-provider.tsx:125-165`). |
| C5 | STILL OPEN | No "Create application" on lead/opportunity menus (`leads/[id]/page.tsx:213-227`). |
| C6 | FIXED (wave 1) | server fills lead from opportunity. |
| C7 | STILL OPEN | Duplicates only a post-save toast (`lib/api.ts:149-150`). |
| C8 | STILL OPEN | `components/common/record-picker.tsx` has no recent records. |
| C9 | FIXED (wave 3) | report filter bar exists (`reports/_components/report-filter-bar.tsx`). |
| C10 | STILL OPEN | Case from opportunity passes no requester (`opportunities/[id]/page.tsx:388`); lead version passes name/email (`leads/[id]/page.tsx:415`). Case dialog from list has no lead picker. |
| C11 | N/A / not re-checked | |

### Part B §7.7 (H1–H5)

| ID | Status | Evidence |
|---|---|---|
| H1 | STILL OPEN | No merge / "possible duplicates" on the lead menu (`leads/[id]/page.tsx:213-227`). |
| H2 | STILL OPEN | Note composer is a plain textarea, no @ picker (`components/detail-shell/record-composer.tsx:91-104`). |
| H3 | N/A here | |
| H4 | STILL OPEN | Case detail has assignment history only, no change history (`cases/[id]/page.tsx:485-503`); applications/tasks none. |
| H5 | N/A (backend) | |

### Part B §7.8 (A1–A8, F10, M1)

| ID | Status | Evidence |
|---|---|---|
| A1 | STILL OPEN | No skip link anywhere; `<main id="main-content">` wraps the sticky header (`components/layout/dashboard-layout.tsx:87-92`); desktop menu is `<aside aria-label="Main navigation">`, not `<nav>` (`NavigationDrawer.tsx:314-316`). |
| A2 | STILL OPEN (not re-verified in depth) | dashboard widgets still drag-only. |
| A3 | STILL OPEN | `DndContext` has no `accessibility.announcements` (`components/opportunities/kanban-board.tsx:99-103`) → ids announced. |
| A4 | STILL OPEN | `SegmentedControl` (`components/common/page-tabs.tsx:65-95`), list quick filters (`components/common/list-toolbar.tsx:38-58`), activity chips (`record-activity-feed.tsx:99-114`) use `role="radio"` with no arrow keys / roving tabindex. |
| A5 | PARTLY | Opportunity form errors still unlinked (`opportunity-form.tsx:124`); case reassign `<Label>` without `htmlFor` (`cases/[id]/page.tsx:539,548`). |
| A6 | STILL OPEN | `components/app-states/page-title.tsx` only sets `document.title`; no focus/announce on route change. |
| A7 | STILL OPEN | Filter-chip remove ≈18px (`list-toolbar.tsx:66`); dashboard "Clear filter" ≈16px, no focus ring (`dashboard-manager.tsx:732`). |
| A8 | FIXED (light) | `--subtle-foreground #667085` on `--muted #F2F4F7` = 4.51:1. Dark: `#85888E` on `#1F242F` = 4.37:1 (just under) — `app/globals.css:136,165`. |
| F10 | PARTLY | Search dialog still has no `DialogTitle` (`global-search.tsx:290-291`). Many icon buttons now use `IconButton`. |
| M1 | STILL OPEN | see U11. |

---

## 2. Findings by area

### 2.1 Navigation & information architecture

**UX-1 · High · Lists forget filters and page when you come back from a record**
- Evidence: `app/dashboard/leads/page.tsx:66-68,73` (`urlFilters`, `filterGroups`, `paginationModel` are local state); `applyFilterGroups` (`:165-172`) never writes the URL; record Back is `router.back()` (`leads/[id]/page.tsx:236`). Same in `opportunities/page.tsx:92-100,204-211`, `cases/page.tsx:47,55-58` (all filters local), `tasks/page.tsx` (page local).
- User experiences: a counsellor filters "Source = Shiksha, Owner = me, page 3", opens a lead, presses Back → page 1, drawer filters gone (only search/quick view/sort survive). A My-day "View all" link lands with `?filters=` that then goes stale as soon as she changes filters, so Back restores the *old* filters.
- Change: keep filters and page in the URL (`useUrlState` for `filters` and `page`), replace history on change; Cases filters too.
- Effort: S–M.

**UX-2 · Medium · Navigation names don't match page names (N10 still open)**
- Evidence: `NavigationDrawer.tsx:141` "Campaigns" → `marketing/page.tsx:266` "Campaigns" or "Journeys", browser tab "Marketing" (`lib/page-titles.ts:21`); nav "Lists" → "Lead Lists" (`lists/page.tsx:230`); nav "Views" → "Smart Views" (`views/page.tsx:585`); nav "Exports" (partners) / palette "Exports" → page "Your exports" (`exports/page.tsx:220`); "Approvals" twice.
- Change: one name each; page H1 = nav label = tab title.
- Effort: S.

**UX-3 · Medium · Exports page has no home in the menu for internal users**
- Evidence: comment at `NavigationDrawer.tsx:53-54` ("Exports moved into each list's Export menu"); internal nav has no Exports; reachable only via ⌘K "Exports" or the toast "Open" action (`components/exports/queue-export-button.tsx:139-146`). An export waiting for approval or ready later in the day is hard to find again.
- Change: link "Your exports" in the account menu and in each Export popover ("See your exports"); badge when one is ready (notification already exists?).
- Effort: S.

**UX-8 · Medium · No breadcrumbs or reliable "up" on records**
- Evidence: `detail-page-header.tsx:55` (Back button only, uses caller's `onBack`); leads/opps `router.back()`; applications full-width "Back to applications" button (`applications/[id]/page.tsx:35-37`); lists `router.push("/dashboard/lists")`.
- Change: small breadcrumb "Leads › Aarav Rao" (link to list with last list state, see UX-1) and Back falls back to the list (U17).
- Effort: S.

**UX-9 · Low · Menu group state and "Pinned" list are incomplete**
- Evidence: group open/closed state not persisted (`NavigationDrawer.tsx:75`); pin-able modules omit Applications, Approvals, Voice bots, Exports (`components/account/personal-preferences.tsx:19-35`).
- Effort: S.

**UX-10 · Low · Partner menu labels are Title Case ("My Leads", "My Opportunities", "My Payouts")**
- Evidence: `NavigationDrawer.tsx:119-126`. Internal menu uses sentence case ("Call center").
- Effort: S (Polish).

### 2.2 Global search, command palette and Create menu

**UX-13 · High · Search can't find what counsellors search for**
- Evidence: `lib/server/crm.ts:2523-2534` — leads by name/email/company/phone; opportunities by **title only**; no cases (case number), no applications (application number), no lists/campaigns/reports; 8 per type, no "See all in Leads". Activities show only notes text (`global-search.tsx:392-398`), tasks title only (`:380-386`).
- User experiences: a parent calls quoting application no. "APP-2026-0042" or case "#311" — search returns nothing. Searching a student's name doesn't surface their opportunity unless the title contains the name.
- Change: add cases (#number, subject, requester), applications (number, applicant), opportunity by lead name; "See all N in Leads" row that opens `/dashboard/leads?q=`; show type + date on activity/task rows.
- Effort: M.

**UX-14 · Medium · Command palette "go to" covers 4 pages; Create covers 4 record types**
- Evidence: `global-search.tsx:83` (`nav-views, nav-reports, nav-exports, nav-automations`) and `:222-227`; Create menu `header.tsx:133-145` (Lead, Opportunity, Task, Activity). No Leads, Opportunities, Tasks, Cases, Applications, Call center, Notifications, Approvals; no Create case / application / note.
- Change: generate go-to commands from the nav model; add Case and Application to Create (module-gated).
- Effort: S.

**UX-15 · Medium · Create › Task leaves the page you were on**
- Evidence: `header.tsx:140` and `global-search.tsx:216` push `/dashboard/tasks?create=1…`. On a lead page the user is taken to the Tasks list to fill the dialog and stays there after saving.
- Change: open the task dialog in place (the record composer already exists) and stay on the record.
- Effort: S.

**UX-17 · Low · Search dialog details**
- Evidence: no `DialogTitle` (`global-search.tsx:290-291`, F10); header placeholder "Search or run a command..." (three dots) vs dialog "Search leads, opportunities, tasks… or type a command" (`header.tsx:112`, `global-search.tsx:297`); group heading "Favorites" (US) while UI elsewhere says "colour" (UK) (`global-search.tsx:312`, `header.tsx:204`); "⌘K" shown on Windows (`header.tsx:115`).
- Effort: S.

### 2.3 Dashboard home ("My day")

**UX-18 · Medium · "Follow-ups due" (activities) and "Tasks due" are two different to-do systems**
- Evidence: `components/dashboard/my-day.tsx:70-85,166-168` — overdue/today **tasks** plus "Follow-ups due" = **activities** with a `dueAt`; activities also have Due/Completed and a bulk "Mark completed" (`app/dashboard/activities/page.tsx:175,312`). The activity form asks "Due Date (optional)" (`activities/activity-form.tsx:219`).
- User experiences: a counsellor can't tell whether to create a task or an activity with a due date for a call-back; follow-ups live in two lists, the Tasks page doesn't show the activity ones.
- Change: decide one model (tasks for future work, activities for things that happened); stop asking for a due date on activities, or show due activities as tasks everywhere.
- Effort: M (decision + UI).

**UX-19 · Low · My day greeting uses the browser clock, cards use workspace time**
- Evidence: `my-day.tsx:52-55,156-157` (`new Date()` hours, `setHours(23,59…)` local) vs `formatWorkspace*` elsewhere.
- Effort: S.

**UX-20 · Medium · First-run checklist misleads (N8) and sits above the page title**
- Evidence: see N8; banner is rendered before `<PageHeader title="Dashboard">` (`app/dashboard/page.tsx:28-30`), and the dismiss "X" permanently hides it for the whole workspace with no undo or confirm (`onboarding-checklist-banner.tsx:39-49,61`).
- Effort: S.

### 2.4 Leads list

**UX-21 · Medium · No Import on the Leads page (N2)**
- Evidence: `leads/page.tsx:358-374` (Create lead, Export, "Lead + opportunity"); `components/data/import-dialog.tsx` unused. Onboarding step "Add or import your leads" → `/dashboard/leads` (`onboarding-readiness-postgres.ts:73`).
- User experiences: an admissions team that gets a fair/expo list in Excel must find Settings › Integrations (admins only).
- Change: "Import" next to Export (permission-gated), opening the existing import flow.
- Effort: M.

**UX-22 · Medium · Row actions are thin; no WhatsApp/email, "Add task" navigates away**
- Evidence: `leads/page.tsx:445-458` — Preview, Edit, Call (`tel:`), Add task = link to Tasks page.
- Change: Call (click-to-call when telephony), WhatsApp, Log outcome, Add task (dialog in place), Change owner.
- Effort: S.

**UX-23 · Medium · "Lead + opportunity" button label is unclear**
- Evidence: `leads/page.tsx:366-372`, `opportunities/page.tsx:476` (`triggerLabel="Lead + opportunity"`) sits next to "Create lead".
- User experiences: two create buttons; the second's meaning (a contextual form that creates both) isn't obvious.
- Change: put it inside the Create split-button menu as "Create lead with opportunity (form)" or name the form.
- Effort: S.

**UX-24 · Low · Bulk assign has no error handling**
- Evidence: `leads/page.tsx:302-317` and `opportunities/page.tsx:404-419` use `try/finally` with no `catch` — a network error leaves the dialog open with no message.
- Effort: S.

**UX-25 · Low · Header count shows all leads, not the filtered count**
- Evidence: `leads/page.tsx:356` (`categoryCounts.all`) while the table shows `totalItems`. Activities page does it right ("N matching", `activities/page.tsx:198`).
- Effort: S.

**UX-26 · Low · Filter drawer exposes model internals**
- Evidence: filter fields "Score confidence", "Likelihood to convert", "Stall risk" as raw numbers; Source is free text (`leads/page.tsx:390-397`).
- Change: source as a picker of known sources; scores as bands/sliders with %.
- Effort: S.

### 2.5 Lead create / edit form

**UX-27 · High · The lead form takes anything (N1) — status is a text box saying "NEW"**
- Evidence: `lib/server/metadata.ts:14-19` (Name label "Lead Name", status `TEXT` default `"NEW"`, source/email/phone `TEXT`); `components/forms/dynamic-field.tsx:43-58` (no `type="email"`/`"tel"`, no `inputMode`, no `autoComplete`). Group heading "General Information" (`DynamicFormRenderer.tsx:229`). Submit button "Save lead" (`:285`). Toast "lead saved successfully" (`:192`). No owner, no tags.
- User experiences: a counsellor types "intrested" in Status and gets a server rejection; on a phone the numeric keypad doesn't appear for Phone; parents' numbers can't be added separately (single phone field).
- Change: status select (workspace statuses), source picker, email/phone inputs with validation and +91 default, owner picker defaulting to me, sentence-case labels, toast "Lead created" with "Open" action.
- Effort: M.

**UX-28 · High · No duplicate check while typing (C7) — counsellors re-enter the same student**
- Evidence: `lib/api.ts:149-150` — after save, "Saved with a duplicate match: X" toast only.
- User experiences: the same student enquires via website, Shiksha and a walk-in; three leads are created and three counsellors call the family.
- Change: on email/phone blur call the dedupe check and show "Possible duplicate: Aarav Rao (owner Priya) · Open" inside the dialog before saving.
- Effort: M.

**UX-29 · Medium · After creating a lead nothing takes you to it**
- Evidence: `app/dashboard/leads/create-lead-dialog.tsx:61-67` closes the dialog and calls `onSuccess`; from the global Create menu the list isn't even visible (`header.tsx:230-235`).
- Change: toast with "Open lead" action, or open the new record directly (like cases do: `cases/page.tsx:193`).
- Effort: S.

**UX-30 · Polish · Dialog copy**
- Evidence: "Add a new prospect to your CRM" (`create-lead-dialog.tsx:48`), "Edit Lead" / "Update lead details and classification" (`edit-lead-dialog.tsx:61-62`), "Unable to load lead details." (`:80`).
- Effort: S.

### 2.6 Lead record

**UX-4 · High · Email and WhatsApp from the record are not CRM actions**
- Evidence: Email `mailto:` (`leads/[id]/page.tsx:265`), WhatsApp `https://wa.me/…` icon link (`:273-275`), opportunity has no WhatsApp (`opportunities/[id]/page.tsx:273-285`). The only in-app send is inside the AI assistant sheet (`components/ai/ai-assistant-panel.tsx:155-170`).
- User experiences: in Indian admissions WhatsApp is the primary channel. Messages sent this way go from the counsellor's personal WhatsApp, are not logged on the timeline, can't use approved templates, and are invisible to the manager. Email the same.
- Change: "WhatsApp" and "Email" quick actions that open a composer with workspace templates (and the AI draft as an option), send via the configured channel, and log to the timeline; keep `wa.me` only as a fallback when no channel is connected (and log a "WhatsApp (personal)" activity).
- Effort: L (depends on messaging channels wave 5).

**UX-5 · High · Activity history is incomplete and can't be corrected**
- Evidence: feed shows activities + notes only (`record-activity-feed.tsx:64-66`), no tasks, cases, emails/WhatsApp (those are in a separate Communications tab), stage/status changes are in History. `components/timeline/timeline.tsx` has no edit/delete; the API supports `PATCH/DELETE /api/notes/[id]` and `PATCH /api/activities/[id]`, but no screen uses them (`components/common/notes-panel.tsx` is unused).
- User experiences: a mistyped note ("parent agreed to pay 2L" on the wrong student) stays forever; a task added from the record "disappears" (U4).
- Change: unified timeline with type chips (Activities, Notes, Tasks, Messages, Changes); per-item menu Edit / Delete (own items, with history); upcoming-tasks strip on top.
- Effort: M.

**UX-6 · High · No Cases or Applications on the lead (N6/C4/C5)**
- Evidence: tabs `leads/[id]/page.tsx:57`; More menu `:213-227` (Create case exists, Create application doesn't); application detail doesn't link back (`applications/[id]/page.tsx:49-57`).
- User experiences: the counsellor's core path is enquiry → counselling → application → documents → fee. From the student's record she cannot see or start the application; from the application she cannot jump to the student to call them.
- Change: Applications tab (with stage) and Cases tab with counts; "Start application" prefilled (lead, opportunity, program from opportunity type, owner = record owner); application header links to lead and opportunity with Call/WhatsApp.
- Effort: M.

**UX-7 · Medium · Record actions you'd expect are missing: Delete, Merge, Follow, Print/Share link**
- Evidence: lead menu (`leads/[id]/page.tsx:213-227`) and opportunity menu (`opportunities/[id]/page.tsx:208-221`) have no Delete (only bulk delete on the list), no Merge/Find duplicates (H1), no Follow/Watch, no "Copy link".
- Effort: S (delete/copy link), M (merge).

**UX-12 · Medium · Phone bottom bar is a different, weaker toolset**
- Evidence: `leads/[id]/page.tsx:393-409`: Call = plain `tel:` (bypasses click-to-call logging/compliance blocks in `hooks/use-click-to-call.ts`), Log, Note, More; Add task, AI assistant, Forms, WhatsApp unreachable (U3). Same at `opportunities/[id]/page.tsx:367-383`.
- User experiences: counsellors in the field use phones most; they can't add a follow-up task from the record on a phone.
- Change: Call → click-to-call when telephony is on; add "Task" and "WhatsApp" to the bar or More.
- Effort: S.

**UX-31 · Medium · Facts duplicated; custom fields read-only (U5)**
- Evidence: Key facts Company/Source/Created (`:283-290`) repeat in Details (`:322-335`); `CustomFieldList` read-only (`:336`); Tags not editable on the record.
- Change: single facts card with inline edit (click-to-edit), custom fields in their groups.
- Effort: M.

**UX-32 · Low · "Opportunities (n)" caps at 100 silently**
- Evidence: `leads/[id]/page.tsx:117` (`limit=100`) — fine for leads; note only.
- Effort: S.

**UX-33 · Low · WhatsApp icon is a 16px target with no visible label**
- Evidence: `leads/[id]/page.tsx:273-275` (`size-4` icon inside `<a>` with no padding) — under the 24px minimum (WCAG 2.5.8).
- Effort: S.

**UX-34 · Medium · Lead preview sheet has a dead "Edit" button and no useful facts**
- Evidence: `components/common/record-preview.tsx:111-114` — `<Button variant="outline"><Pencil/>Edit</Button>` with **no onClick**; shows only "Primary Contact" + Company (uppercase labels, `:97,105`), "Full Details" / "Open Full View" / "Record Preview" Title Case (`:70,74,117`); "Loading record details..." text, "No data found".
- User experiences: the eye icon on every lead row opens a sheet that can't do anything; Edit does nothing.
- Change: show status, owner, last activity, next task, quick actions (Call, WhatsApp, Log, Task); wire Edit or remove it.
- Effort: S.

### 2.7 Composer (note / task) and owner change

**UX-16 · Medium · "Add task" offers only Today/Tomorrow/In a week at 5 pm, me as owner**
- Evidence: `components/detail-shell/record-composer.tsx:17-26,119-137` ("Due at 5 pm. Change the time, owner or details later on the Tasks page."); 5 pm is the **browser's** clock, not the workspace time zone; no task type (call/visit/email), no priority, no owner.
- User experiences: "Call back the father at 7:30 pm tomorrow" — impossible without leaving the record.
- Change: date-time picker with quick chips, owner (default me), type; Enter to save stays.
- Effort: S.

**UX-35 · Low · Owner change rules differ between records**
- Evidence: lead/opportunity reason optional (`components/detail-shell/owner-control.tsx:77`); case reason required (`cases/[id]/page.tsx:200-203,548`); bulk reason required.
- Effort: S.

**UX-36 · Low · @mentions not available in notes (H2)** — see prior table. Effort M.

### 2.8 Opportunities list / board / record

**UX-37 · High · Opportunity create picks the lead from a 100-item dropdown (C2)**
- Evidence: `opportunities/opportunity-form.tsx:84,115-122`; label "(email)" renders "Name ()" when email is empty (`:121`). When opened from a lead that is not among the newest 100, the Select's value has no matching item, so it shows "Select a lead" although a lead is set.
- User experiences: in any real workspace (thousands of students) the counsellor cannot find the student; from a record it looks unselected.
- Change: `RecordPicker entity="lead"` (already used in tasks).
- Effort: S.

**UX-38 · Medium · Opportunity form fields are raw (Priority text "MEDIUM", "Amount" vs "Value")**
- Evidence: `lib/server/metadata.ts:29-35` (Title Case "Opportunity Type", "Expected Close Date"; Priority `TEXT` default "MEDIUM"); list/detail say "Value" (`opportunities/page.tsx:280`, `[id]/page.tsx:258`).
- Effort: S.

**UX-39 · Medium · Board: edit pencil invisible on touch; no "drop here" in empty columns; type must be chosen first**
- Evidence: `components/opportunities/kanban-card.tsx` (edit button `opacity-0 … group-hover:opacity-100`); empty column renders nothing (`kanban-board.tsx:147-157`); board shows "Choose an opportunity type" until picked (`opportunities/page.tsx:542-551`); screen readers hear ids (A3).
- Effort: S.

**UX-40 · Low · List has no bulk stage change and no per-row stage menu**
- Evidence: selection actions Assign/Voice bot/Delete only (`opportunities/page.tsx:569-575`); row menu Edit/Open lead (`:514-517`).
- Effort: S.

### 2.9 Tasks

**UX-41 · Medium · The task editor is one very long dialog**
- Evidence: `tasks/page.tsx:810-940` — title, description (single-line `<Input>`, `:832`), status, priority, owner, due, reminder, recurrence+escalation, lead, opportunity, related activity, comments, add comment, NBA panel, checklist & dependencies, team queue — all in a `maxWidth="sm"` dialog.
- User experiences: quick edits (move due date) require scrolling a phone-height dialog; description can't hold multiple lines.
- Change: drawer with sections (Basics first; Repeat/escalate, Checklist, Queue collapsed); multi-line description; inline due-date change from the row (snooze menu: +1h, tomorrow 10 am, next week).
- Effort: M.

**UX-42 · Low · "Calendar" view is a list of lanes**
- Evidence: `tasks/page.tsx:970,1036` (`calendarLanes`; Days/Weeks/Months grouping). Users expecting a calendar grid will be surprised.
- Change: rename to "Agenda" or build a week grid.
- Effort: S (rename).

**UX-43 · Low · "Related to" opens a popover, not the record**
- Evidence: `tasks/page.tsx` columns "Related to" (`RecordPreviewPopover` button). One more click to call the student from a task.
- Change: link + inline Call icon.
- Effort: S.

### 2.10 Activities

**UX-44 · Medium · Activities can't be edited or deleted anywhere**
- Evidence: row menu = Open lead / Open opportunity / Mark completed (`activities/page.tsx:262-280`); timeline has no item menu (UX-5).
- Effort: S–M.

**UX-45 · Polish · Activity form labels Title Case and date-only due**
- Evidence: `activities/activity-form.tsx:56-61,147,219,239,264` ("Activity Type *", "Due Date (optional)", "Related Lead", "Related Opportunity"); `dueAt` is `DATE` (no time).
- Effort: S.

### 2.11 Lists & Smart Views

**UX-46 · High · Smart-list status filter is hard-coded to NEW/QUALIFIED/CONTACTED/LOST/CONVERTED**
- Evidence: `app/dashboard/lists/page.tsx:29-38`. Same hard-coded statuses in `components/forms/crm-placement-editor.tsx:58`, `components/forms/form-editor.tsx:197`, `app/dashboard/automations-v2/[id]/builder-shared.tsx:76`, `reports/_components/custom-report-builder.tsx:31` (plus settings pages). The workspace's own lead statuses (`useLeadStatuses`) are used on the Leads page.
- User experiences: an admissions workspace with statuses like "Counselled", "Application started", "Fee paid" cannot build a smart list or automation on them; picking "Qualified" silently matches nothing.
- Change: use the workspace status list everywhere (`useLeadStatuses`).
- Effort: S.

**UX-47 · Medium · Lists pages use a different style and Title Case**
- Evidence: `lists/page.tsx:113` validation by toast ("List name is required") instead of inline; headers "List Name", "Modified On" (`:155,197`); `lists/[id]/page.tsx` "Lead Name", "Created On", "Untitled Lead", "-" for empty (others use "—"); no phone cards.
- Effort: S.

**UX-48 · Medium · Three saved-filter systems, no Views switcher on lists (N4)** — see prior table. Effort M–L.

### 2.12 Reports

**UX-49 · Low · Report library state not kept; odd "Export report list" action**
- Evidence: `reports/page.tsx:29` search is local state; secondary action "Export report list" (`:72`) is of little use next to Schedules/Metrics.
- Effort: S.

(U20 still open — see table.)

### 2.13 Marketing (campaigns)

**UX-50 · Medium · Campaign screen (U7) plus misleading messages**
- Evidence: see U7; plus `marketing/page.tsx:268` error "Marketing data could not be loaded. **Your draft has been kept.**" (there's no draft on this page); launch failure always says "Approve the campaign before launch and confirm the audience has recipients" whatever the server said (`:214`); generic "Failed to update campaign status" (`:164`); the first campaign is auto-selected on load (`:131-137`) so the action panel acts on something the user didn't pick; Suppress has no confirmation or address validation (`:229-243`); Delivery/Sender tables show raw `channel`/`status` values.
- Effort: M.

### 2.14 Call center & telephony

**UX-11 · High · Call outcomes aren't tied to the call, and nothing prompts for them (C3)**
- Evidence: no caller passes `callLogId` (only `log-call-outcome-dialog.tsx:42,51,121`); call center "Live calls"/"Missed calls" rows have no Log outcome / Call back actions (`call-center/page.tsx:104-145`); inbound popup offers "Quick Create Lead", "Assign to Me", "Add Activity", "Open Timeline" but **no Log outcome** (`providers/inbound-call-popup-provider.tsx:125-165`).
- User experiences: after 60 calls a day the counsellor logs outcomes against the record, not the call; recordings and outcomes don't line up; missed calls need manual dialling.
- Change: click-to-call returns the call id; when the call ends open Log outcome prefilled; "Call back" and "Log outcome" on call rows and in the popup.
- Effort: M.

**UX-51 · Medium · Call center shows raw values and has no skeleton**
- Evidence: `call-center/page.tsx:130` `{call.direction} · {call.status}` (e.g. "OUTBOUND · NO_ANSWER"); "Unlinked" label (`:95`); `<h3 className="font-bold">` card titles vs `font-semibold` elsewhere; "Agent Availability" and "On Break" Title Case (`:90,263`); loading is plain text "Loading the call center…" (`:550`); error "Workspace data is unavailable." (`:553`).
- Effort: S.

**UX-52 · Medium · Inbound-call popup copy and semantics**
- Evidence: raw status badge `{lead.status}` → "NEW" (`inbound-call-popup-provider.tsx:147`); Title Case buttons (`:133,153`), "No matching Lead found", "Recommended Next Actions" (`:180`); `<Link><Button>` nests interactive elements ("Open Timeline").
- Effort: S.

**UX-53 · Low · Availability toggle defaults to Offline silently and shows colour only on phones**
- Evidence: `components/layout/agent-availability-toggle.tsx:32-35,57-59` (fetch failure leaves "OFFLINE"; label hidden below md).
- Effort: S.

### 2.15 Cases

**UX-54 · Medium · Case record is a one-off layout (U15/H4) with Title Case and unlabeled fields**
- Evidence: hand header (`cases/[id]/page.tsx:236-241`); uppercase section labels (`:382,391,401`); "View Lead", "View Opportunity" links (`:392-393`) instead of names; reassign dialog `<Label>New Owner</Label>` / `<Label>Reason</Label>` without `htmlFor` (`:539,548`); no type/queue editing; comment box "Post" for both public reply and internal note — easy to send an internal remark to the requester (`:440-452`); attachments can't be removed; "Loading..." in communication history.
- Change: shared record header with quick actions (Reply, Internal note, Assign, Change status), separate "Reply to requester" vs "Internal note" tabs with distinct button labels, requester linked to lead name.
- Effort: M.

**UX-55 · Medium · Cases list: no owner filter, no sort, no bulk, no phone cards, filters not in URL**
- Evidence: `cases/page.tsx:55-58,219-245,248-272`; Subject has no required marker (`:290`); case dialog from the list can't link a lead.
- Effort: M.

### 2.16 Applications (education core)

**UX-56 · High · Application record is a read-only stub disconnected from the student**
- Evidence: `applications/[id]/page.tsx:33-87` — plain "Loading application…" text, "Back to applications" full-width button, details list without links to lead or opportunity, no owner change, no call/WhatsApp, no notes/activity, no documents summary at the top (eligibility/workflow are below the fold), "No stage history yet." unstyled.
- User experiences: counsellors spend most of the admissions season inside applications (documents, fee, offer). They can't contact the applicant or see the conversation from here.
- Change: use the record shell (header with stage, owner, Call/WhatsApp/Email, links to lead and opportunity; tabs: Checklist & documents, Activity, Stage history, History).
- Effort: M.

**UX-57 · Low · Application form copy**
- Evidence: `applications/page.tsx` "Search Lead names" (`:317`), "Applicant (Lead)" (`:329`), "Applicant unavailable" (`:161`).
- Effort: S.

### 2.17 Approvals

**UX-58 · Medium · "Review" links don't open the item; reassignment approvals aren't here**
- Evidence: `approvals/page.tsx:32-39` — Campaign → `/dashboard/marketing` (not `?campaignId=`), Template → `/dashboard/settings/integrations?section=messaging` (non-admins can't open Settings), Payout → `/dashboard/payouts` (admins only in nav); ownership reassignments that "sent for approval" (`owner-control.tsx:36`) are reviewed only in Settings › Security › Approvals (`settings/security/approvals/page.tsx:81`).
- User experiences: a team lead who isn't an admin approves blind or hits a dead end; a rep's reassignment waits in an inbox their manager can't see.
- Change: deep links to the exact item; include reassignment approvals for designated approvers.
- Effort: M.

### 2.18 Notifications

**UX-59 · Low · Unread count and keyboard use in the bell**
- Evidence: page's "Unread" tab counts only loaded rows (first 50) (`notifications/page.tsx:79,107`); bell panel puts plain buttons inside a Radix `DropdownMenu` so arrow-key navigation doesn't reach them (`components/layout/notification-bell.tsx:67-102`); fixed `w-[360px]` overflows 320px phones; no link to notification preferences from either.
- Effort: S.

### 2.19 Forms & public pages

**UX-60 · Medium · Public form inputs aren't mobile-friendly**
- Evidence: `components/forms/public-form-renderer.tsx:446-454` — PHONE renders `type="text"` (no `tel`, no `inputMode`), no `autoComplete` for name/email/phone; default labels "Tab 1"/"Section 1" (`:62-63`) can leak if a form has none.
- User experiences: students fill enquiry forms on phones — no numeric keypad, no autofill → drop-offs.
- Effort: S.

**UX-61 · Medium · Public form and unsubscribe page don't show the institution**
- Evidence: public form shows form name + "Powered by Unnatify" (`components/forms/public-form-page.tsx:26-32`), no workspace logo/name, no privacy/consent line; unsubscribe page doesn't say which organisation (`app/unsubscribe/[outboxId]/page.tsx:52-58`) and lower-cases channel names ("whatsapp messages", "sms").
- Change: workspace logo/name and privacy link on public pages; proper channel names.
- Effort: S–M.

**UX-62 · Polish · Form builder palette labels Title Case**
- Evidence: `components/forms/form-editor.tsx:178-187` ("Short Text", "Long Text", "Radio Buttons", "Hidden Field").
- Effort: S.

### 2.20 Account / profile / preferences

**UX-63 · High · Personal "Currency" setting relabels amounts without converting them**
- Evidence: `components/account/personal-preferences.tsx:222-229` (Currency override); `providers/general-settings-provider.tsx:29` puts `currencyOverride` into display settings; `lib/display/format.ts:9-34` formats every amount with that currency — no conversion.
- User experiences: a user who picks USD sees a ₹5,00,000 fee as "$500,000" on every opportunity, report and dashboard — wrong numbers presented as fact.
- Change: remove the personal currency override (keep number format), or show amounts in their stored currency.
- Effort: S.

**UX-64 · Low · Profile page copy and error wiring**
- Evidence: "unless an admin sets a User-Agent Mapping" (`app/dashboard/account/page.tsx:52`); phone validation error uses `profile-name-error` id and the catch says "Your name couldn't be saved." (`:42,60`).
- Effort: S.

### 2.21 Auth pages

**UX-65 · Low · Sign in / Log in / Log out wording and two-factor naming**
- Evidence: login subtitle "Log in to your account to continue", button "Sign in" (`app/login/page.tsx:191,339`); account menu "Log out" (`header.tsx:215`); toast "Password changed and logged in" (`:163`); "Two-factor authentication" (login `:185`), "Two-factor sign-in" (account `account/page.tsx:73`), "Two-step verification" (tab title `lib/page-titles.ts:51`). Login field errors aren't linked with `aria-describedby` (`login/page.tsx:277-280,318-320`). Login card style (rounded-3xl, bold 56px buttons) differs from forgot-password (`forgot-password/page.tsx:41-66`).
- Effort: S.

---

### 2.22 Mobile / responsive

**UX-66 · High · On phones, list cards are view-only: no call, no complete, no select**
- Evidence: `components/ui/data-table.tsx:476-485` renders each `mobileCard` inside one `<button>` that opens the row; `rowActions`, row selection and the status select are not rendered on cards (density/columns are hidden too, `:339,367`). Leads card shows the phone as text only (`leads/page.tsx:460-470`); Tasks card has no complete tick (`tasks/page.tsx:743-753`) — the desktop list has one (`:560-575`).
- User experiences: a counsellor on the move can't tap-to-call from the lead list, can't tick off a task, can't bulk-assign — every action costs an extra screen.
- Change: allow a trailing action slot on cards (Call on leads, complete on tasks, overflow menu), and long-press to select.
- Effort: M.

**UX-67 · Medium · Lists without phone cards (M1/U11)** — Cases, Lists, List detail, Views, Form submissions, Exports (8-column table), Marketing campaigns, Reports sections, Voice-bot tables. Effort M.

**UX-68 · Low · Notification panel and some popovers have fixed widths**
- Evidence: bell `w-[360px]` (`notification-bell.tsx:67`), export popover `w-[340px]` (`queue-export-button.tsx` PopoverContent). Overflow on 320px devices.
- Effort: S.

### 2.23 Accessibility roll-up (new, beyond the prior A-items)

**UX-69 · Medium · Record tabs aren't tabs**
- Evidence: `components/detail-shell/workspace-tabs.tsx:26-32` — `role="group"` of `aria-pressed` buttons; no `tablist/tab/tabpanel`, no arrow keys, while page-level `PageTabs` does it properly (`page-tabs.tsx:31-49`).
- Effort: S.

**UX-70 · Low · Nested interactive elements**
- Evidence: inbound popup `<Link><Button>` ("Open Timeline", `inbound-call-popup-provider.tsx:156-161`); marketing campaign cards are `role="button"` divs containing a favourite `<Button>` (`marketing/page.tsx:330-354`).
- Effort: S.

**UX-71 · Low · Native `window.confirm` in two places**
- Evidence: `components/ai/ai-assistant-panel.tsx:90`, `hooks/use-editor-dismiss-guard.ts:15` — unstyled, inconsistent with the app's confirm dialog.
- Effort: S.

**UX-72 · Low · Loading states announced as plain text in several places**
- Evidence: call center (`call-center/page.tsx:550`), application (`applications/[id]/page.tsx:41`), record preview (`record-preview.tsx:84`), unsubscribe / case survey ("Loading...", `case-survey/[id]/page.tsx:52`), case communication history.
- Effort: S.

### 2.24 Education-specific gaps (counsellor lens)

**UX-73 · High · A student lead has one phone and one email; no parent/guardian contact**
- Evidence: built-in lead fields name/email/phone/company/source/status (`lib/server/metadata.ts:14-19`); lead type has no guardian/alternate phone (`types/leads.ts`, no match for guardian/parent/alternate). The record's Contact card shows one email and one phone (`leads/[id]/page.tsx:262-279`).
- User experiences: in Indian admissions the parent is often the decision-maker and the number that answers. Counsellors keep the parent's number in a note or a custom text field, which can't be clicked to call/WhatsApp, isn't searchable by phone, and isn't de-duplicated.
- Change: "Contacts" on a lead (student, father, mother, guardian) each with phone/WhatsApp/email and a call button; search and dedupe over all of them.
- Effort: L.

**UX-74 · Medium · "Company" is the wrong word for a student lead**
- Evidence: Company is a fixed field shown in list (under the name), form, contact card, key facts, search (`leads/columns.tsx:122`, `metadata.ts:17`, `leads/[id]/page.tsx:287`). Workspaces can't rename built-in fields.
- Change: let workspaces relabel/hide built-in fields (e.g. "School / college", or hide), or an "education" field preset (course of interest, intake, city, 12th %).
- Effort: M.

**UX-75 · Medium · No "course / programme of interest" on the lead to drive the application**
- Evidence: applications need a program (`applications/page.tsx:336`), opportunities a type; the lead has no program field, so the counsellor re-picks it at every step (C5).
- Effort: M.

### 2.25 Copy — remaining Polish items

**UX-76 · Polish · Create vs New verbs** — "Create lead", "Create task", "Create bot", "Create opportunity" vs "New case" (`cases/page.tsx:216`), "New campaign" (`marketing/page.tsx:265`), "New report" (`reports/page.tsx:68`), "New form", "New application", "New lead list". Design standard says "Create record" (`27_UI_DESIGN_STANDARD.md:125,217`). Effort S.

**UX-77 · Polish · Three-dot ellipses and ASCII "--"** — "Saving...", "Queuing...", "Posting...", "Submitting...", "Loading..." alongside "Searching…"; "--" in 8 user strings (N14). Effort S.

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
