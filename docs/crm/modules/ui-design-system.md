# UI and design system

The CRM's design standard, shared components, navigation, the UI/UX improvement rounds, accessibility and the open UI backlog. (The Unnati Vidya website has its own design system: see [../../unnatividya/UNNATIVIDYA.md](../../unnatividya/UNNATIVIDYA.md).)

## What it is

One Radix/shadcn + Tailwind design system (MUI removed in July 2026), neutral surfaces with forest green `#1b6c31` as the accent, four user palettes (forest, ocean, sunset, grape) in light and dark, and shared building blocks: `PageHeader`, `DetailPageHeader`, `StandardDialog`, `FormField`, `ErrorSummary`, `DataTable` (with mobile cards), `RecordPicker`, `StatusBadge`, `ListToolbar`, `SegmentedControl`, `PageTabs`, `WorkspaceTabs`, Communications shared `OptionSelect`, `RowActionsMenu`, `FormSkeleton`, brand components `BrandLogo` / `BrandMark` (assets in `public/brand/`, see its README).

## How it works

### Design rules (standard 27, Sep 2026, plus the 14 Dec review §5)
1. Start with the user's task: identify a record, understand it, act, confirm, continue.
2. Give the main work the most space; navigation, filters and admin support it.
3. Essentials first; advanced settings behind a named control (don't remove capability for a clean screenshot).
4. One predictable pattern for the same interaction everywhere; reuse the shared components above before making new ones.
5. Design for real content width, long data and failure states; reflow pages, scroll real tables/canvases locally, never hide focused controls or errors.
6. Make state explicit: scope, unsaved changes, progress, blocked actions, errors; separate saved, draft, published, queued, accepted, delivered, failed and unavailable (no green success just because a request was accepted).
7. Quiet surfaces: page `#F6F7F9`, cards/tables `#FFFFFF`, borders `#E4E7EC`, text `#101828` / `#475467`; green only for primary buttons, links, focus and selection; tinted sentence-case status pills; rows 40 px (32 px compact); system font stack with tabular numbers.
8. Keep tenant branding separate from user theme preferences (a logo never recolours the permission/status system).
9. Short feedback transitions only; respect reduced motion (use `transition: none`, not `0.01ms`, in reduced-motion rules).

### Navigation
Five task groups plus Settings (round-1 decision 27): My work (Dashboard, Tasks, Activities, Approvals), Sales (Leads, Opportunities, Applications, Lists, Views), Service (Cases, Call center), Marketing & automation, plus the **Communications** group (Email campaigns, Templates, Senders, Domains, Reports, Email setup; P3-Q17) and Voice bots. My account (`/dashboard/account`) for every user; Settings for admins; Settings home grouped with search/breadcrumbs; Messaging & AI shows sub-headings (X-06, local).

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

## Pending

Open packages from the 14 Dec 2026 consolidated review (each with acceptance criteria in the archived review; historical IDs kept):
- **UI-04** list context and Back: detailed filters and page kept in URL; direct-entry Back fallback on lead/opportunity records (UX-1, UX-8, UX-48, R2-U17, N4: one view switcher on lists).
- **UI-05** typed lead form: email semantics, owner/source from configured data, live duplicate preview honouring warn/block rules (UX-26, UX-27 rest, UX-28/C7, UX-29, UX-38, UX-46/U13). Status dropdown done 21 Dec (`ac99871`).
- **UI-06** mobile action parity: header quick actions on phones, DataTable mobile cards with selection and row actions without nesting controls (UX-11, UX-12, UX-22, UX-33, UX-40, UX-51–53, UX-66, R2-U3, U10, U11).
- **UI-07** search breadth: phone in record pickers, opportunity matching beyond title, more than 8 per family, "see all", recent records in pickers, search dialog title (UX-13, UX-14, UX-17, C8, C12, N5).
- **UI-08** related records: Cases and Applications tabs on leads, paged linked opportunities (UX-6, UX-32, UX-56, N6, N16, C4, C5, B12).
- **UI-09** feed corrections: note edit/delete/pin, permitted activity correction, @mention picker, inline custom-field edit, upcoming-task strip, deletion policy (UX-5, UX-7, UX-31, UX-36, UX-44, R2-U4, R2-U5, B01, B02, B13).
- **UI-10** merge with per-field choices (`fieldChoices`) (B03, H1).
- **UI-11** keyboard and landmarks: roving focus in SegmentedControl/ListToolbar/feed chips, linked tab/panel pattern for WorkspaceTabs, PageTabs panel ids, skip-to-content link, route-change focus, drag alternatives for dashboards/Kanban/builders (UX-59, UX-69, UX-70, UX-72).
- **UI-12** responsive tables and dialogs: Cases, lists, Smart Views, submissions, admin/report tables; notification dropdown width; Kanban touch/keyboard (UX-39, UX-55, UX-67, UX-68, R2-U11).
- **UI-13** dashboard edit mode simplification; onboarding readiness from real configuration, not seeded types; follow-up vs task queues (UX-18, UX-19, UX-20/N8, R2-U6).
- **UI-14** Settings and account IA: consistent naming (Lists/Lead Lists, Views/Smart Views), export history in the account menu, pinning options, split the shared Integrations state hook, "Approvals" naming, help entry points (UX-2/N10, UX-3, UX-9, UX-58, UX-64, R2-U1, R2-U2, R2-U8, R2-U16, R2-U18, B09).
- **UI-15** cases and applications on the common record/list patterns (UX-35, UX-54, R2-U9, R2-U15, B10 CSAT responses, B11 knowledge feedback).
- **UI-16** quick task creation in context with explicit date/time/owner (UX-15, UX-16, UX-41, UX-42, UX-43).
- **UI-17** truthful scoring/NBA/AI states (U02, U03, U15, U16, B04, B07, B08, B14; ML01–ML21) — see [ai-ml.md](ai-ml.md).
- **UI-18** reports and finance surfaces: shared tables, retained library state, workspace currency, chart alternatives (UX-49, R2-U12, R2-U20, B05).
- **UI-19** public forms and form-builder accessibility (UX-60, B06).
- **UI-20** platform-admin clarity (R2-U14).
- **UI-21** copy, typography, status and motion: common Create/Save wording, no raw enums, two remaining native `window.confirm` guards (editor dismiss, AI navigation), uppercase labels, ASCII ellipses (UX-10, UX-23, UX-25, UX-30, UX-45, UX-47, UX-57, UX-62, UX-65, UX-71, UX-76, UX-77, R2-U10, R2-U13, N14).
- **UI-22** measured performance budgets (redundant fetches, unbounded pickers, heavy builders; dev CSP/webpack hydration note).
- **UI-23** education configuration (guardian/minor, terminology, course preferences) — needs product/privacy decisions.
- **UI-24** final role, accessibility and browser acceptance (tenant admin, rep/manager, restricted, partner, platform admin; 1280/1440/768/320/390; light/dark; zoom; keyboard; screen reader).
- Frontend foundations (audit §4.6, round-2 wave 6): TanStack Query never added (203 files fetch their own way; `/users` fetched in 28 places; user picker downloads all users per keystroke, FE-2); untyped API data (FE-3); lint rules off (3,970 warnings when on, FE-4); stale responses overwrite newer ones (FE-7); shared list links fire requests twice (FE-8); 110 of 113 pages client-rendered, public forms carry the whole app (FE-9); browser vs workspace time zone (FE-16); Smart Views download up to 5,000 records per tab (FE-5); count/bulk fan-out (FE-6).
- Round-2 section 2 items not covered by later work (U1–U20 detail in the archived round-2 plan) and wave 4 list (N1–N16, C1–C11, H1, H2, H4, A1–A8, F10, M1) — superseded by phase D and the UI-xx packages; check before building.
- `scripts/ui-auth-provisioning-smoke.cjs` was broken at its reset-password step (Oct 2026); 51 `ui-*.cjs` browser smokes not run in the Dec gates (need a running app + browser).
- Owner browser checks of phase A screens (contextual Create forms, call chip, IP allowlist page, 2FA enrol, Activity/History tabs).

## Known issues / risks

- No browser was available to most agents; many UI changes were checked only by tests and static markup.
- Dev "1 Issue" badge = CSP `eval()` notice; Playwright dark mode needs `localStorage.theme = 'dark'`; `FormField` around a Radix `Select` gives no accessible name (use `builder/select-field.tsx`); recharts animations make headless screenshots empty (`isAnimationActive={false}`).

## Where the code is

`src/components/ui/`, `src/components/layout/`, `src/components/common/`, `src/components/brand/`, `src/app/globals.css`, `src/lib/settings-pages.ts`, `public/brand/`, `scripts/ui-*.cjs` (browser smokes writing to `ui-audit-2026-09/`).

## Older sources

`05_DESIGN_SYSTEM_PRD.md`, `06_DESIGN_SYSTEM_HANDOFF.md`, `26_UI_REVIEW_AND_REMEDIATION_PLAN.md`, `27_UI_DESIGN_STANDARD.md`, `28_UI_IMPLEMENTATION_PROGRESS.md`, `UI_UX_IMPROVEMENT_PLAN.md`, `UI_UX_FINDINGS_BY_FILE.md` (per-file findings, Oct), `UI_UX_ROUND_2_PLAN.md`, `UI_UX_CONSOLIDATED_REVIEW_2026-12-14.md`, `ui-review-2026-12-14/` (evidence JSON + screenshots), `product-readiness-audit/03-frontend.md`, `04-ux-core.md`, `ui-audit-2026-09/BROWSER_REVIEW.md` (kept in place with the folder).
