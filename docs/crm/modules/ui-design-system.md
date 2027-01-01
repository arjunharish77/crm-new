# UI and design system

The CRM's design standard, shared components, navigation, the UI/UX improvement rounds, accessibility and the open UI backlog. (The Unnati Vidya website has its own design system: see [../../unnatividya/UNNATIVIDYA.md](../../unnatividya/UNNATIVIDYA.md).)

## What it is

**To build or change a screen, follow [../DESIGN_SYSTEM.md](../DESIGN_SYSTEM.md):** it is the working rulebook (which component for which job, sizes, settings layout, windows, tabs, speed, wording, checklist). This file keeps the status, history and open items.

One Radix/shadcn + Tailwind design system (MUI removed in July 2026), neutral surfaces with forest green `#1b6c31` as the accent, four user palettes (forest, ocean, sunset, grape) in light and dark, and shared building blocks: `PageHeader`, `DetailPageHeader`, `StandardDialog`, `FormField`, `ErrorSummary`, `DataTable` (with mobile cards), `RecordPicker`, `StatusBadge`, `ListToolbar`, `SegmentedControl`, `PageTabs`, `WorkspaceTabs`, Communications shared `OptionSelect`, `RowActionsMenu`, `FormSkeleton`, brand components `BrandLogo` / `BrandMark` (assets in `public/brand/`, see its README).

## How it works

### Design rules (standard 27, Sep 2026, plus the 14 Dec review §5)
1. Start with the user's task: identify a record, understand it, act, confirm, continue.
2. Give the main work the most space; navigation, filters and admin support it.
3. Essentials first; advanced settings behind a named control (don't remove capability for a clean screenshot).
4. One predictable pattern for the same interaction everywhere; reuse the shared components above before making new ones.
5. Design for real content width, long data and failure states; reflow pages, scroll real tables/canvases locally, never hide focused controls or errors.
6. Make state explicit: scope, unsaved changes, progress, blocked actions, errors; separate saved, draft, published, queued, accepted, delivered, failed and unavailable (no green success just because a request was accepted).
7. Quiet surfaces: page `#F6F7F9`, cards/tables `#FFFFFF`, borders `#E4E7EC`, text `#101828` / `#475467`; green only for primary buttons, links, focus and selection; tinted sentence-case status pills; rows 32 px, 36 px with two lines in a cell (the "comfortable" choice adds 4 px); system font stack with tabular numbers.
10. Compact scale (owner, 23 Dec 2026): on a desktop buttons, text boxes and pick lists are 32 px high (`h-8`), row buttons 28 px, cards have 16 px padding, sections sit 16 px apart, page titles are 20 px with a short description beside them; below 768 px controls stay 40 px for fingers. Two page widths (`page-width.ts`), both starting at the left. Windows are 444, 600 or 900 px; a full-height side panel only for long editors and previews. New screens follow this; don't add `h-10`, `p-6` or `space-y-6` in a page.
8. Keep tenant branding separate from user theme preferences (a logo never recolours the permission/status system).
9. Short feedback transitions only; respect reduced motion (use `transition: none`, not `0.01ms`, in reduced-motion rules).

### Navigation
Main menu (since 23 Dec 2026, deployed 25 Dec 2026): My work (Dashboard, Tasks, Activities, Approvals), Sales (Leads, Opportunities, Applications, Lists, Views), Service (Cases, Call center, Voice bots), Marketing & automation (Journeys, Forms, Automations), Communications (one Campaigns entry for every channel, Email templates, Email reports, Email setup, which opens Settings › Messaging & AI › Email; Email senders only for people who are not admins), Insights (Reports, Leaderboard, Payouts). The menu shows only what the person can use. My account (`/dashboard/account`) for every user; Settings for admins: eleven groups, one open at a time, each page built to the one settings layout in [../DESIGN_SYSTEM.md](../DESIGN_SYSTEM.md); Messaging & AI has six entries (Email, WhatsApp, SMS, Sending limits, Snippets, AI assistant), each a page with tabs. Super Admin: Workspaces, Email, Health, Security. The first Tab press on any page offers "Skip to content".

## Owner decisions

**Round 1, UI/UX improvement plan (1 Oct 2026, decisions 1–35, all implemented by 3 Oct):** 1 keep forest green default with ocean/sunset/grape palettes; 2 owner-provided SVG logo (done 3 Oct); 3 system fonts + tabular numbers; 4 tenant currency setting, default ₹ INR with Indian grouping; 5 leads list defaults (25 rows; Name, Phone click-to-call, Status, Owner, Last activity, Next task, Score, Source); 6 tenant-configurable lead statuses with categories Open/Converted/Lost; 7 record quick actions (Log call/activity, Add note, Add task, Status/Stage, Owner; rest in "…"); 8 My account for every user, hide Settings from non-admins; 9 redirect `/dashboard/admin/*` duplicates to Settings, move plans/rate limits/usage to Platform admin; 10 mobile included (cards, sticky bottom action bar); 11 Phase 2 order Search → Leads → Lead detail → Opportunities → Tasks → Activities → Dashboard; 12 delete unused components; 13 `/f/{slug}` is the official public form link (`/public-form/{id}` redirects); 14 fix the timeline data bug first; 15 merge feature flags into Modules; 16 self-service forgot-password email; 17 owner-change reason optional single, required bulk; 18 "My day" default dashboard; 19 neutral surfaces, green as accent; 20 40 px rows, 32 px compact; 21 one compact Score column, NBA hidden by default; 22 collapse the main sidebar to a 64 px rail inside Settings; 23 keep summary column + tabs record layout, simplified; 24 quiet navigation style; 25 tinted sentence-case badges; 26 temporary audit users deleted after screenshots; 27 five task groups + Settings; 28 new Settings groups and URLs with redirects, Integrations split; 29 builders: draft autosave, explicit Publish, versions, undo/redo; 30 Reports = Library → Viewer → Builder; 31 delete model: archive with Undo, restore 30 days, then purge; typed confirmation for irreversible actions; 32 Payouts workspace in main navigation; 33 add UI for back-end features with no screen; 34 stage editor moves records before deleting a stage; 35 remove the broken Plans page and "Revenue: Unavailable" tile. Later the same day: remove 3 direct-export routes; stop returning the signing secret (rotate with 24 h overlap); template approval as an off-by-default switch; report sharing (Everyone / Only me and admins); Smart Views server-side filters; archive/restore for views, reports, rules, templates; drafts for report builder, campaign composer, dashboard edit; §8 "verify and fix"; "reach everyone" (batched audiences, campaign launch continued in the worker, journey enrolment batched; 0136).

**Round 2 (4 Oct 2026):** Q6 wait for confirmation before building section 2 (U1–U20); Q8 TanStack Query as the shared data cache (never added); Q13 comment clean-up and moving old plans to an archive approved; Q14 wave order approved. See [../BACKLOG.md](../BACKLOG.md) for waves 4–8.

**Website redesign** decisions are separate (website Q1–Q29).

**User request (27 Oct 2026):** voice-bot UI follows the design system.

## Done

| Item | Status | Release |
|---|---|---|
| Design-system consolidation (shadcn only), theme selector | deployed | Jul 2026 |
| September UI remediation (shell, mobile navigation, sticky headers, bounded dialogs) | deployed | Sep–Oct 2026 |
| Round 1 plan: every phase, deferred items, large-file split, §8 verify-and-fix, logo (migrations 0118–0136) | deployed | 5 Oct 2026 |
| Round 2 waves 0–3 and dashboard/appearance fixes | deployed | 5 Oct / 28 Oct 2026 |
| Contextual prefill P1–P14, phase A A8 truthful forms UI | deployed | `c606f5e` |
| Communications UI (WP-3O), Piece 3 Batches A/B/C, Integrations IN-06…IN-12 | deployed | `sha-7eafaae`, `sha-1a09c6a` |
| Branding UI, Workspace profile reflow (UI-01–UI-03) | deployed | `sha-7eafaae` |
| X-06 Settings sub-headings, MF-02 wording, permission-aware buttons | production accepted (`05c5c97`, 22 Dec) | owner browser checks passed 22 Dec |
| Fixes from the full review of 23 Dec 2026 ([status of every finding](../UI_REVIEW_2026-12-23.md#status-of-every-finding)) | deployed 25 Dec 2026 (`b0b244f`) | — |
| Eight everyday items (owner: A, 23 Dec 2026): Back in a new tab, lists keep their page, search for cases and applications, Exports in the menu, actions on phone cards, task window, choices when merging, audit lines for deletes | deployed 25 Dec 2026 (`b0b244f`) | — |

## Pending

**Checked against the code and the running app on 23 Dec 2026** (105 workspace pages on desktop and phone as an admin). The packages come from the review of 14 Dec 2026; their full acceptance text is in the archived review. "Built" below means locally tested and browser checked, waiting for the release. The open items of this table were built the same evening, except the ones still listed.

| Package | Built | Still open |
|---|---|---|
| **UI-04** list context and Back | Leads, Opportunities, Activities, Tasks, Cases and Applications keep search, filters and page in the address (`use-url-paging.ts`); Back on a record opened in a new tab goes to its list (`use-back-to-list.ts`) | Saved filters are kept in the CRM and work on every device (UX-48; built 25 Dec 2026, locally tested) — [core-records](core-records.md#done) |
| **UI-05** typed lead form | Workspace statuses, one list of sources, duplicate warning while typing, pick lists for priority and type, workspace statuses in every builder (UX-46), email keyboard on phones | — |
| **UI-06** phone actions | Bottom bar with Call, Email, WhatsApp, Disposition, Note and More; Complete and Edit on task cards; every list card has the select box and the row's actions menu, page buttons on one row (`data-table.tsx`); call center and incoming call window say what went wrong (UX-51 to UX-53) | The chat button covers part of a row while scrolling; the end of a page leaves room for it |
| **UI-07** search | Search by phone, three per type with "See all", accessible title; cases and applications, also by number; opportunities also by their lead; the lead picker finds a phone number and starts with recent records | — |
| **UI-08** related records | Cases and Applications tabs on leads and opportunities; a tab shows a number only when there is something, and says when it lists only the newest | — |
| **UI-09** notes and activities | Edit, delete and pin a note; @mentions, which notify the colleague (`mention-textarea.tsx`, `note-mentions.ts`); unsaved note text is kept; correct a hand-logged activity from the record; edit a custom field in place; next task on the record; change history on cases, applications and tasks (H4) | — (the recycle bin, B13, is built: 25 Dec 2026, local; see [core-records](core-records.md)) |
| **UI-10** merging duplicates | The two records side by side; choose the record to keep and the value for each field; see what moves; start from a lead or an opportunity | — |
| **UI-11** keyboard and screen readers | Skip link; arrow keys in every kind of tab, tabs linked to their panels; keyboard moves on the board and in lists of rules, stages, types and form fields; dashboard widgets move and resize from their menu; names on controls | Not tried with a real screen reader (UI-24) |
| **UI-12** tables and pop-ups on phones | Cards for Cases, Lists, Users, Teams, Views, campaigns, the audit log, sales groups and form submissions; the notifications panel fits a 320 px phone | — |
| **UI-13** dashboard and first steps | One "customize" mode; one "all caught up" message; the setup checklist counts a pipeline only when it can be used (UX-20) | One to-do list built 25 Dec 2026 (UX-18; locally tested) |
| **UI-14** settings and account | One name per page, Import on Leads and Opportunities, settings groups, Admin approvals, Insights › Exports in the menu; sign-in history (B09); each Integrations section loads when opened | No Help entry (needs help content from the owner) |
| **UI-15** cases and applications | Case list like Leads: sort, filters, cards, export; case page with the shared header, customer rating and comment (B10) and change history; votes shown to article authors (B11) | — |
| **UI-16** quick tasks | One task window everywhere (`create-task-dialog.tsx`): Create › Task, search, a lead's row and a record's Add menu, without leaving the page; due date and time, owner, "More options" | — |
| **UI-17** scoring and AI | Recommendations say what they really do; score fields hidden while model scoring is off | Which model and version made a score, decision history (B04), quality limits (B08): with the ML fix, see [ai-ml.md](ai-ml.md) |
| **UI-18** reports | See [reports-analytics.md](reports-analytics.md#pending) | See there |
| **UI-19** public forms | Headings, phone box, branded reply-to page, email and number boxes, autofill, fields moved without dragging in the form builder | Superseded: topic choices on the preference page (B06; owner, 14 Dec: one "Unsubscribe from all") |
| **UI-20** Super Admin | Menu groups, plain words, real environment, honest health; Branding & domain tab on the workspace page; a Super Admin without a workspace goes to Super Admin instead of an empty dashboard | — |
| **UI-21** wording | Main pages, one time format, sentence case, "…" everywhere, the app's own confirm boxes. `BUSINESS_COMMUNICATION` was only the name of a test template | — |
| **UI-22** speed | Each record loads once; email composer data loads once; reports on very large workspaces (BE-7) | 24 requests on a lead without cases, 25 with (measured 25 Dec 2026; each remaining one fills something visible); no agreed limits |
| **UI-23** education fields | — | Guardian and course of interest: not built, custom fields instead (owner, 25 Dec 2026). Minors and an own word for "Company" still need an owner decision |
| **UI-24** final acceptance | Admin, manager, counsellor and partner logins; desktop, 390 px and 320 px; light and dark | A real iPhone or iPad, a screen reader, saving through every form (Safari and Firefox engines, tablet width, 200% zoom and text: 110 screens each, 27 Dec 2026, locally tested) |

**Second review, 23 Dec 2026 evening (layout, density, windows, speed):** findings and a suggested order in [../UI_REVIEW_2_2026-12-23.md](../UI_REVIEW_2_2026-12-23.md); the owner chose to build it before the release (23 Dec 2026, B). All seven steps and the leftovers are built and browser checked (24 Dec 2026), deployed 25 Dec 2026 (`b0b244f`): compact scale, window sizes, long pages, one export box, one task window, paging on tables and card lists, no loading jumps, Super Admin in the shared look, one settings layout (K1), one kind of tabs (K4), smaller script downloads (S3), phone width and dark mode checked. A full review of the release followed, with fixes; see that file's Build status and the LEDGER. Owner, 23 Dec 2026: everything should be more compact; the lead page stays as it is.

Also open:
- Frontend foundations (audit §4.6, round-2 wave 6): TanStack Query never added (203 files fetch their own way; `/users` fetched in 33 places on 23 Dec 2026; user picker downloads all users per keystroke, FE-2); untyped API data (FE-3); lint rules off (3,970 warnings when on, FE-4); ~~stale responses overwrite newer ones~~ (FE-7; 25 Dec 2026, local: a request whose answer depends on a choice on the screen takes a signal from `src/hooks/use-abortable-request.ts`, so the older answer is dropped); ~~shared list links fire requests twice~~ (FE-8; lists wait for `ready` from `use-url-paging.ts` / `use-list-url.ts`; still open: a page opened on a later tab also mounts its first tab for a moment); 110 of 113 pages client-rendered, public forms carry the whole app (FE-9); ~~browser vs workspace time zone~~ (FE-16; 27 Dec 2026, locally tested: a typed date and time goes through `workspaceDateTimeInputToIso`, a shown one through `formatWorkspaceDateTimeInput`); Smart Views download up to 5,000 records per tab (FE-5); count/bulk fan-out (FE-6).
- Round-2 section 2 items not covered by later work (U1–U20 detail in the archived round-2 plan) and wave 4 list (N1–N16, C1–C11, H1, H2, H4, A1–A8, F10, M1) — superseded by phase D and the UI-xx packages; check before building.
- Browser check scripts (`scripts/ui-*.cjs`, 56): brought up to date on 25 Dec 2026 (locally tested). On 26 Dec two repeated AI checks were removed and 320 px is now tested at normal text size, with 200% text at desktop width; the two are not combined (owner, 25 Dec 2026). One runner, `scripts/ui-smokes.sh`, and a shared helper, `scripts/ui-lib.cjs`; local addresses only; `populated-scope` no longer writes to a database. On the build of 25 Dec afternoon 44 passed, 4 need an AI provider and 10 failed on faults in the screens; seven of those faults were fixed the same day (long words that don't wrap in the page title, the application checklist, the metric list and a payout cycle's heading; Service desk › Knowledge base on a phone; the New metric window losing typed text on Escape; a refused bulk "Assign manager" clearing the selection). Application numbering at 200% on a desktop was fixed on 26 Dec; that day's build is the first where every check passes (54 pass, 2 need an AI provider). Left: "Create template" closing on Escape. How to run them: OPERATIONS §2.1. CI does not run them. Playwright is not a project dependency and stays outside the project (owner, 25 Dec 2026).
- Owner browser checks of phase A screens (contextual Create forms, call chip, IP allowlist page, 2FA enrol, Activity/History tabs).

## Known issues / risks

- No browser was available to most agents; many UI changes were checked only by tests and static markup.
- Dev "1 Issue" badge = CSP `eval()` notice; Playwright dark mode needs `localStorage.theme = 'dark'`; `FormField` around a Radix `Select` gives no accessible name (use `builder/select-field.tsx`); recharts animations make headless screenshots empty (`isAnimationActive={false}`).

## Where the code is

`src/components/ui/`, `src/components/layout/`, `src/components/common/`, `src/components/brand/`, `src/app/globals.css`, `src/lib/settings-pages.ts`, `public/brand/`, `scripts/ui-*.cjs` (browser smokes writing to `ui-audit-2026-09/`).

## Older sources

`05_DESIGN_SYSTEM_PRD.md`, `06_DESIGN_SYSTEM_HANDOFF.md`, `26_UI_REVIEW_AND_REMEDIATION_PLAN.md`, `27_UI_DESIGN_STANDARD.md`, `28_UI_IMPLEMENTATION_PROGRESS.md`, `UI_UX_IMPROVEMENT_PLAN.md`, `UI_UX_FINDINGS_BY_FILE.md` (per-file findings, Oct), `UI_UX_ROUND_2_PLAN.md`, `UI_UX_CONSOLIDATED_REVIEW_2026-12-14.md`, `ui-review-2026-12-14/` (evidence JSON + screenshots), `product-readiness-audit/03-frontend.md`, `04-ux-core.md`, `ui-audit-2026-09/BROWSER_REVIEW.md` (kept in place with the folder).
