# Core records

Leads, opportunities (types and stages), activities, notes, tasks, lead lists, smart views, custom fields, lead statuses, the four do-not-contact flags, record history and the phone-number standard.

## What it is

The everyday CRM objects. Leads carry contact data, owner, status, source, custom fields and contact flags; opportunities belong to an opportunity type with stage definitions (the old pipeline product surface was removed in July 2026); activities and notes form the record feed (Activity and History tabs); tasks have playbooks, dependencies, checklists, recurrence, reminders, SLA and queues; lead lists (static and smart) and saved views drive lists and audiences. Module keys LEADS, OPPORTUNITIES, ACTIVITIES, TASKS, LISTS, VIEWS (CORE always on).

## How it works

- **Creation:** one creation path per record type through the repositories (`createLeadForTenant`, `leads-postgres.ts`, `opportunities-postgres.ts`, `create-records.ts`); lead creation/update writes the record, audit row and webhook-outbox rows atomically with idempotency-key support (audit WP08). Since `ae8d52b` (16 Dec) **the creator owns** leads and opportunities created in the CRM (`creatorOwns`; distribution skipped); API keys, public forms, website push and imports keep assignment rules.
- **Edits:** last save wins, changed fields only (partial PATCH with a row lock; phase A decision 25). Field permissions apply on edit (see [access-permissions.md](access-permissions.md)).
- **Feed and history** (`record-feed.ts`, `record-history.ts`, `change-history.ts`): Activity and History tabs with the same design; compact rows expanding inline; added-by / modified-by with the named source ("Automation: X", "Web form: Y", "Import: file", "Plivo", "Voice bot: Z", "System · Call disposition"); read-only feed; "Deleted by X" tombstones; change history renders as a table Field | Old value | New value ("Not recorded" for old rows). Keyset paging (no OFFSET); email activities sort by latest event (`activitySortAt`, WP-L).
- **System activity types** (migration 0141): Call, Email, WhatsApp, SMS, Call Disposition and each "Voice bot: <name>" are locked against manual creation; "Call (logged manually)" and "Email (logged manually)" were deleted with their activities in 0206.
- **Custom fields:** `CustomFieldValue` for leads, opportunities and activities (forms, detail, list columns, filters, smart views, import/export, web forms, v1 API, merge, permissions — voice-bot decision 25). Dropdown values match loosely (`src/lib/option-match.ts`: capitals/extra spaces only, exactly one fitting option); an unmatched saved value shows as "<value> (not in the list)" and is never lost (`ac99871`).
- **Lead statuses:** workspace-defined (`lead-statuses-postgres.ts`); the record form's Status is a dropdown of workspace labels (`ac99871`). Hard-coded NEW/QUALIFIED in builders is a known gap (UX-46).
- **Contact flags** (migration 0197): `Lead.doNotEmail`, `doNotCall`, `doNotSms`, `doNotWhatsapp`, default false, append-only `LeadContactFlagChange` history; opportunities use their lead's flags. Do not Email is set automatically on unsubscribe, hard bounce and spam complaint on every lead with the same address; the others are manual. Sidebar "Do not contact" section; bulk "Do not contact" action in Manage Leads / Manage Opportunities (batches of 200). Intake (CSV, API, website push) only adds restrictions (WP-3M).
- **Duplicates:** workspace dedupe rules (warn/block), duplicate scans, merge. Before a merge the two records are shown side by side (`GET /api/dedupe/matches/[id]/compare`); the person picks the record to keep and, per field, whose value stays (`keepFrom`: field → record id). The server reads the values itself, so a hidden value is neither shown nor sent; hidden fields follow the normal rule. When two opportunities are of different types, the stage stays with the kept record (23 Dec 2026, local).

- **Views** (`src/app/dashboard/views/`, `src/components/views/`; no table of their own, stored in `CustomReport` with `chartType = 'SAVED_VIEW'` and `config.tabs[]`): one view holds one or more tabs, each its own list with its own record type, filters, columns, order and counts. Record types: leads, opportunities, activities (calls, dispositions and meetings are activity types), tasks, cases, applications, partners, payouts, reports. The tabs with their counts are the top of the page; the open view and tab are in the address (`?viewId=…&tab=…`). Leads, opportunities, activities and tasks filter on the server; the others in the browser, up to 5,000 records (a count then ends in "+"). A person who can't open a record type sees "Off" on its tab. Campaigns, journeys and reports built on a view read its **first** tab of their record type; the editor says so when there are two (`view-tabs.ts`).

### Phone-number standard (phase A section A9, migrations 0148–0149)
- **Storage is E.164 everywhere** (`+919876543210`) for lead, user, custom Phone fields and case requester phone; returned by APIs, exports and webhooks by default.
- `Lead` and `User` also store `phoneCountryCode` (`91`) and `phoneNational` (`9876543210`), **shown in exports only**; written together from one `phoneColumns()` call; DB check `Lead_phone_parts_consistent` / `User_phone_parts_consistent`.
- Workspace display format (Settings › Workspace › Phone display format): `DASHED` (default `+91-9876543210`), `E164` or `DIGITS`. Workspace default phone country (India +91) interprets local input.
- Input: searchable country dropdown + national number; invalid phones are refused everywhere (UI, APIs, forms, automations, custom Phone fields); imports reject the row and continue.
- Parser: `src/lib/phone.ts` (libphonenumber-js/max on the server, lighter build in the browser); `phoneKey()` / `phoneParts()`; never reduce to the last ten digits. Regenerate the country table with `npx tsx scripts/generate-phone-countries.ts`.
- Tokens `{{<record>.<field>[.<variant>]}}`, variants `.e164`, `.dashed`, `.digits`, `.national`, `.countryCode`, `.countryCodeDigits`, `.nationalDial`; bases `{{lead.phone}}`, `{{lead.<key>}}`, `{{opportunity.<key>}}`, `{{owner.phone}}`, `{{agent.phone}}`, `{{callerId}}`, `{{recipient}}`; old aliases kept (`@leadPhone`, `@AgentNumberWithoutCC`, `{{lead.phoneE164}}` …). Escaping is done by the shared renderer per context (URL, JSON, header, form, plain, HTML).
- **Smarter phone import (deployed in `05c5c97`, 22 Dec):** `phoneForImport` reads a number that is invalid for the workspace country but valid with "+" (11+ digits) as international, with a preview warning ("N phone numbers read as international") and a row-report note; refused when dropping any one digit leaves a valid local number (protects mistyped Indian mobiles like `79876543210`).

## Owner decisions

- **Views work like LeadSquared Smart Views (owner, 23 Dec 2026):** a view isn't one list; it has several tabs on top, each with its count, and each tab can show data of any module.
- **Saved filters and Views stay two things (UX-48; owner, 23 Dec 2026: B):** saved filters move from the browser into the CRM, so a person has them on every device.

- **Record details (22 Dec 2026):** "Key facts" becomes **Lead Details** (above Do not contact) and **Opportunity Details**; admins pick the fields for the whole workspace ("Admins, for the workspace"); custom fields are picked from the existing ones ("Pick from existing fields only"); opportunities get the same ("Yes, same for opportunities"). Built in Settings › Data › Record details (deployed `sha-e557fa0`, production accepted 22 Dec): standard fields, calculated facts (score, last activity, open value) and active custom fields, shown/not shown and drag order, Reset to default; defaults = the old six lead facts / seven opportunity facts; stored in `TenantConfig.featureFlags.recordLayout` (no migration); values come from the permission-masked record (hidden → "Hidden"). Code: `src/lib/record-details.ts`, `src/lib/server/record-layout.ts`, `/api/settings/record-layout`, `src/components/records/record-details.tsx`, `src/components/admin/record-fields-picker.tsx`.
- Phase A (3–4 Dec 2026, numbers from PHASE_A_STOP_SHIP_PLAN §5): **25** last save wins, changed fields only; **36** E.164 everywhere plus country-code and national-number columns, exports only; **37** every phone variant as tokens in webhooks, connectors, push, click-to-call, messaging and voice bot; **38** invalid phones on import or API: reject the row; **39** phone work ships with phase A, A9 first; **40** machine default format E.164; **41** `{{lead.phoneCountryCode}}` keeps `+91`; **42** invalid custom phone fields refused; **43** add a Users export; **44** automation message steps merge `{{…}}` placeholders; **45** activity history: both tabs, same design, compact rows, no repeated fields, added/modified by with named source, read-only, "Deleted by" tombstones; **46** score changes not shown in History; **47** pinned notes in date order with a "Pinned" label; **48** retention clearing leaves a History entry without the old text; **49** merges show one "Merged with …" entry.
- Activity-history requirements (owner, 3 Dec 2026) as in decision 45.
- Voice-bot decisions 9–10 (system activity types; call facts read-only; custom fields and notes editable by editors; only admins delete) and 25 (build lead/opportunity custom fields first, 27 Oct 2026).
- Do-not-contact flags (14 Dec 2026): see [communications-email.md](communications-email.md) — four flags, default false, auto Do not Email on unsubscribe/hard bounce/complaint for every lead with the address, others manual, editable by users with field permission, single and bulk (Q1–Q6). Erasure keeps opt-outs as a hash (14 Dec).
- Creator owns records created in the CRM; rules don't override (16 Dec 2026, permissions audit decision A).
- Wave 3 decision 3 (26 Oct 2026): won/lost deals count by actual close date (`Opportunity.closedAt`, migration 0138).
- "Don't call me" (voice-bot decision 21) stops bot calls only; not a consent opt-out.

## Done

| Item | Status | Release |
|---|---|---|
| Direct-Postgres repositories, tasks module (0012, 0024–0028), views governance (0029), record sharing (0031), lead/opportunity create APIs, duplicate rules | deployed | Jul–Sep 2026 |
| Custom fields for leads/opportunities everywhere (decision 25); system activity types (0141) | deployed | 28 Oct 2026 |
| Phone standard A9 (0148, 0149), activity history A7 (0162–0163), truthful forms A8, contextual prefill P1–P14 | deployed | `c606f5e` (13 Dec) |
| Do-not-contact flags (0197), postal address per workspace, flag intake rules (0203) | deployed | `sha-7eafaae` (15 Dec) |
| Creator ownership; template-action enforcement on create/edit/delete | deployed | `sha-ae8d52b` (16 Dec) |
| Change history as a table | deployed | `sha-bff205c` |
| Views as tabs with counts, cases and applications as tab types | locally tested, browser checked (23 Dec 2026, not committed) | — |
| Loose dropdown match, "(not in the list)", Status dropdown in forms | deployed | `sha-ac99871` (21 Dec) |
| Smarter phone import (`phoneForImport` + "+" fallback guard); phone fill from linked calls | production accepted (`05c5c97`, 22 Dec) | owner browser checks passed 22 Dec |
| **One task window (23–24 Dec 2026):** add and edit use the same window on the Tasks page, a lead and an opportunity (short form, the rest under "More options"); an edit sends only what changed; "Add task" everywhere (`components/tasks/create-task-dialog.tsx`, `task-form.ts`). Card lists on a record (calls, messages, linked records) show ten at a time | locally tested | [UI_REVIEW_2](../UI_REVIEW_2_2026-12-23.md#build-status) |
| **Review fixes to the task window (24 Dec 2026):** a draft kept after leaving the page stores only the boxes that were changed, so reopening it cannot put back an old priority or due date; Enter in the title ignores text still being composed (Indian-language typing); the same window opens from a view's row menu and from the incoming-call popup | locally tested | [UI_REVIEW_2](../UI_REVIEW_2_2026-12-23.md#build-status), [DESIGN_SYSTEM](../DESIGN_SYSTEM.md) |

## Pending

- Root-cause data for the UNext "MUJ Course" dropdown (stored values vs options) not yet seen (P2 ledger 16 Dec).
- **Reseed the Demo Tenant** — migration 0206 deleted its 800 seeded manual call/email activities and unlinked 200 tasks; run `npm run demo:seed` / `demo:reset` on production with `DEMO_PASSWORD` when the owner wants a clean demo (P2 ledger 16 Dec).
- UI packages UI-04, UI-05, UI-07 to UI-10 and UI-16 touch these pages; what is built and what is open, checked 23 Dec 2026: [ui-design-system.md](ui-design-system.md#pending).
- Email matching is case/format-sensitive in places (`Priya@Gmail.com` vs `priya@gmail.com`) and phone suppression matching was exact-string (BE-27, LEGAL-10; audit §4.2) — phone side fixed by A9; email side unverified.
- **Recycle bin (planned; owner, 23 Dec 2026: A):** a deleted lead or opportunity goes to a recycle bin for 30 days and admins can restore it; after that it is gone for good. Needs a new migration; build after the release of 23 Dec 2026.
- Today, deleting leads or opportunities is a hard delete with no events or undo. Each one leaves an audit line with its name and no contact details; more than 20 at once is flagged for review (`writeDeleteAuditRows`; BE-31, 23 Dec 2026, local); delete/archive exposure policy on records (B13) (audit §4.2; UI review).
- Ending the last record-creation paths that skip `createLeadForTenant` (phase A §7, follow-up after A2).
- Student lead model: guardian/parent contact, course of interest, configurable "Company" label, minor indicators (UX-73/74/75, phase D; UI-23 needs product/privacy design).
- **Saved filters kept in the CRM (planned; UX-48, owner, 23 Dec 2026: B):** today they are in browser storage (`loadPresets`/`savePresets` in `advanced-filter-drawer.tsx`; Leads, Opportunities, Activities, Lists). Keep the ones people already have. Build after the release of 23 Dec 2026.
- **One to-do list (planned; UX-18, owner, 23 Dec 2026: A):** tasks are for work still to do, activities for what has already happened. The activity form stops asking for a due date and offers "Add a task"; existing follow-ups stay on My day until they are done. Build after the release of 23 Dec 2026.
- Dedupe merge can store a non-E.164 phone with null parts (phase A messaging M-8, unverified); lead create scores the raw input phone (M-4, unverified).
- Phone: no AI summaries etc. — see telephony. Hindi interface, multi-currency, custom objects (audit §7.2 P2) — planned later.
- Old checklist (verified 22 Dec 2026): opportunity stage governance (#232), lead status transition rules (#226), custom-field lifecycle (#212), activities calendar/edit history (#234, #235), approval-task type (#238) — verdicts in [../LEGACY_GAP_CHECKLIST_OPEN.md](../LEGACY_GAP_CHECKLIST_OPEN.md), gaps in [BACKLOG](../BACKLOG.md#leadsquared-checklist-gaps-verified-22-dec-2026).

## Known issues / risks

- Bulk "Do not contact" changes don't fire lead-updated automations/webhooks.
- Under RLS enforcement (phase F) the `lower(btrim(email))` index is unusable; a stored normalised email column is needed first (F2).

## Where the code is

`src/lib/repositories/{leads,opportunities,activities,notes,tasks,lead-lists,lead-statuses,views,custom-field-values,dedupe,stages,record-share}-postgres.ts`, `src/lib/server/{crm,create-records,record-feed,record-history,change-history,tasks,dedupe,contact-flags*,phone,phone-tokens}.ts`, `src/lib/{phone,option-match,field-permission-map}.ts`, `src/hooks/use-record-access.ts`, `src/app/dashboard/{leads,opportunities,activities,tasks,lists,views}/`, `src/components/{leads,opportunities,record-feed,timeline,tasks,views}/`. Migrations 0012, 0024–0031, 0138, 0141, 0148–0149, 0162–0163, 0197, 0203, 0206.

## Older sources

`PHONE_NUMBER_STANDARD.md`, `phase-a/a7-activity-history.md`, `a8-truthful-forms-ui.md`, `a9-phone.md`, `d-demo-prefill.md`, `PHASE_A_STOP_SHIP_PLAN.md`, `UI_BACKEND_PARITY_AND_ML_AUDIT.md`, `communications-p2/LEDGER.md` (16–21 Dec), `11_PRE_VPS_FULL_CHECK.md`, `LEADSQUARED_GAP_CHECKLIST.md`.
