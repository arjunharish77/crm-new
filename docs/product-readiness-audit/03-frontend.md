# 03 — Frontend code-quality audit (CRM, `crm/src`)

Status: COMPLETE (written incrementally; last update 2026-12-03). Read-only audit; nothing in the repo was changed.
Scale assumption (from coordinator): 10–50 customer workspaces, up to 500 users per deployment, a few million leads.

Scope: `src/app` (excluding `src/app/api`), `src/components`, `src/hooks`, `src/providers`, client-side `src/lib` (excluding `lib/server`, `lib/repositories`, `lib/db`), `src/types`. Out of scope: `apps/unnatividya` and the other excluded folders.

Paths below are relative to `crm/` unless stated. "L" = line. Every cited line was read during this audit.

---

## Summary

| Severity | Count |
|---|---|
| Critical | 0 |
| High | 6 |
| Medium | 11 |
| Low | 8 |
| **Total** | **25** |

The frontend is functional and visibly improved by waves 1–3 (double mounting gone, polling paused, abortable lists on the four main pages, debounced audit search, shared `PageHeader`/`StandardDialog`/`useConfirm`/`ErrorState` adoption is high). What is not ready for a sale is the **foundation**: no data cache (the TanStack Query decision was never implemented), weakly typed API data (two-thirds of calls return `any`), lint rules that would catch real bugs are switched off so the lint gate reports zero, in-memory caches that survive a sign-out into the next user's (possibly other workspace's) session, and a Smart Views page that pulls up to 5,000 records per tab into the browser, which does not hold up at a few million leads.

### Top 10

1. **FE-1 (High)** Module-level caches outlive sign-out, sign-in and impersonation; the next person in the same tab can see the previous workspace's users, custom fields, forms and lead statuses.
2. **FE-2 (High)** No shared data layer: the TanStack Query decision (Q8) was not implemented, 203 files fetch ad hoc in effects, and `/users` is fetched in 28 files.
3. **FE-3 (High)** API data is untyped: `apiFetch<T = any>`, ~670 of ~1,018 calls return `any`, `User` has an `any` index signature, 1,368 frontend `any`s, and entity types are duplicated.
4. **FE-4 (High)** The lint gate is disabled in practice: 0 problems today, 3,970 with the switched-off rules on, including real bug classes (255 set-state-in-effect, 10 impure renders, 9 use-before-declare, 21 dependency bugs).
5. **FE-5 (High)** Smart Views downloads up to 5,000 rows per tab, 500 at a time and one after another, then filters in the browser using the **browser's** time zone.
6. **FE-6 (High)** Count and bulk fan-out against multi-million-row tables: tasks fires 6 count queries and opportunities 4 on every filter change; bulk delete and remove still send one request per record.
7. **FE-7 (Medium)** Stale-response races remain on cases, list detail, the record activity feed, audit-log comments and dashboard cross-filters.
8. **FE-8 (Medium)** Deep links fire every list request twice, because `useUrlState` starts from the fallback; it also monkey-patches `window.history` globally.
9. **FE-9 (Medium)** Every route is a client component with a client-only shell; public forms carry the whole signed-in provider stack and call `/auth/me` for every anonymous visitor.
10. **FE-10 (Medium)** Bundle and request weight: the header bundles three create dialogs into every page, and the lead page statically imports about 25 panels that each fetch on mount (17 data-loading panels plus 3 page requests; the lead's tasks and the user list are fetched twice).

---

## Measured metrics (method)

| Metric | Value | Method |
|---|---|---|
| Frontend TS/TSX files (app excl. api, components, hooks, providers) | 412 files, 85,158 lines | `find … \| xargs cat \| wc -l` |
| Files with `"use client"` | 378 of 412 | grep `^"use client"` |
| Pages (`page.tsx`) | 113; **110 are client components**. The 3 server ones are `app/page.tsx` (a redirect) and `marketing/campaigns/new`, `marketing/campaigns/[id]` | head -5 of each page |
| `loading.tsx` / `error.tsx` / `not-found.tsx` | loading: 1 (`app/dashboard/loading.tsx`); error: 3 (`app/`, `dashboard/`, `platform-admin/`) + `global-error.tsx`; not-found: 1 (root) | find |
| `next/dynamic` imports | 2 (`app/dashboard/page.tsx:12`, `opportunities/page.tsx:55`) | grep `dynamic(` |
| `apiFetch` call sites | ~1,018: 487 untyped `apiFetch(` + 531 `apiFetch<…>`, of which 183 are `apiFetch<any…>` → **~670 (66%) return `any`** | grep |
| Files calling `apiFetch` | 221, of which 203 also use `useEffect` | grep / comm |
| `useEffect(` / `setLoading(true)` / `Array.isArray` | 415 / 136 / 513 | grep |
| Stale-response protection | `useAbortableRequest` in 5 files (leads, opportunities, activities, tasks, global search); `AbortController` in 20 files; 24 `let cancelled/mounted/alive` guards | grep |
| `useState<any` | 168 | grep |
| `any` tokens (`: any`, `<any>`, `as any`, `any[]`) | 1,286 (708 in `app/dashboard`); `as any` 92; `(user as any)` 56 | grep |
| ESLint (current config) | **0 problems** in 1,315 files | `npx eslint src --format json` |
| ESLint with the 13 disabled rules + `no-console` on (as warnings) | **3,970**. Frontend: no-explicit-any 1,368, **set-state-in-effect 255**, no-unused-vars 135, no-console 21, exhaustive-deps 21, preserve-manual-memoization 11, purity 10, immutability 9, incompatible-library 6, unused disable directives 5, refs 3, no-empty-object-type 2, use-memo 1, no-unused-expressions 1. Server: no-explicit-any 2,000, no-unused-vars 80, no-console 40 | `npx eslint src --rule '{…:"warn"}' --report-unused-disable-directives-severity warn`; JSON in `scratchpad/audit/fe/eslint-strict.json` |
| `tsc --noEmit` | 0 errors | `--incremental false` |
| `tsc` + `noUncheckedIndexedAccess` | 885 (frontend 121, server 179, tests 482, scripts 103). The frontend count is low only because `any` hides index access | same, plus the flag |
| `tsc` + `noUnusedLocals` / `noUnusedParameters` | 176 (frontend 103, server 65) | same, plus the flags |
| Never-imported source files | 19 files, ~2,219 lines | script resolving every `@/` and relative import across `src`, `scripts`, `tests` (`scratchpad/audit/fe/dead.py`) |
| Shared-list refetching (calls / files) | `/users` 29 / 28; `/teams` 25 / 19; `/opportunity-types` 21 / 16; `/custom-fields` 18 / 10; `/lead-lists` 15 / 10; `/roles` 14 / 11; `/sales-groups` 13 / 10 | grep of `apiFetch` endpoint literals |
| react-hook-form | 12 files use `useForm`; 27 files submit hand-rolled `useState` forms; `components/ui/form.tsx` used by 1 file | grep |
| Shared components | `PageHeader` 95 files, raw `<h1>` in 16 pages; `StandardDialog` 95 vs raw `<Dialog>` 10; `DataTable` 17 vs raw `ui/table` 31 files; `useConfirm` 67, `window.confirm` 1; `RecordPicker` 9 vs hand-built `users.map(...)` selects 18 | grep |
| Local status/tone maps | ~26 (`Record<…>` with `bg-`/`text-status`/tone values) vs `StatusBadge` in 20 files | python regex |
| Raw palette classes (`bg-green-600` etc.) | 58 in 25 files; hex colours 112 in 14 files; `bg-white`/`text-black` ~0 outside ui primitives; `dark:` variants 13 | python regex |
| Loading UI | 25 pages / 36 files still show "Loading…" text; 23 pages use skeletons | grep |
| Silent catches | 105 `.catch(() => undefined/null/[]/{})` | grep |
| `toast.error(error.message …)` | 304 of 510 `toast.error` | grep |
| Locale-less `toLocaleString(` | 83 | grep |
| Raw `setInterval` | 4 (all voice-bot); `useVisibleInterval` 4 users | grep |
| Memoisation | `React.memo` 1, `useMemo` 94, `useCallback` 154 | grep |

---

## Prior findings status (docs/UI_UX_ROUND_2_PLAN.md Part B §7.3, §7.4, §7.9)

| ID | Prior finding | Status | Evidence (re-measured 2026-12-03) |
|---|---|---|---|
| P1 | App mounted twice | **FIXED** | `providers/auth-provider.tsx:66-83` re-keys only on an identity change after the first answer; `general-settings-provider.tsx:38-41` has no key; `components/layout/dashboard-layout.tsx:72` waits for auth |
| P2 | No shared data cache | **STILL OPEN** | TanStack Query (answer to Q8) **not adopted**: it isn't in `package.json` and there is no `useQuery` anywhere. `/users` is still fetched in 28 files (was 27–28). Three ad-hoc module caches appeared instead, and none is identity-scoped (FE-1) |
| P3 | Requests per page vs the rate limit | **PARTLY** | Leads now uses bulk endpoints (`leads/page.tsx:273,324`) and one status-counts call (`:143`). Still open: **tasks fires 6 count requests** (`tasks/page.tsx:127`, `:274-289`) and deletes one request per task (`:491`); opportunities fires 4 count requests (`opportunities/page.tsx:58,166-179`); list members are removed one by one (`lists/[id]/page.tsx:169`); partners are suspended sequentially (`settings/access/partners/page.tsx:99-107`); widget layout saves PATCH each widget (`dashboard-manager.tsx:266`) |
| P4 | Heavy libraries on every page | **PARTLY** | Dashboard editor and stage analytics are dynamic. New: the header statically imports the three create dialogs (`layout/header.tsx:27-29,230-249`), which pull in `ContextualFormsPanel` (695 lines), `DynamicFormRenderer`, react-hook-form, `opportunity-form` and `activity-form` |
| P5 | Public pages carry the signed-in app | **STILL OPEN** | `app/layout.tsx:44-61` wraps every route (including `/f/[slug]`, `/public-form`, `/unsubscribe`, `/case-survey`) in the Auth, Notification, InboundCallPopup and Dialogs providers; AuthProvider calls `/api/auth/me` for every visitor (`auth-provider.tsx:31-56`) |
| P6 | Shell renders nothing on the server | **STILL OPEN** | `dashboard-layout.tsx:18,36-50,72-80`: a placeholder until `mounted` (matchMedia plus a storage read) and auth settle |
| P7 | Task completion not optimistic | **FIXED** | `tasks/page.tsx:450-458` updates first and rolls back on failure |
| P8 | "Loading…" text instead of skeletons | **PARTLY** | 25 pages (was 51 of 86) |
| P9 | Polling in hidden tabs | **FIXED, but new code regressed** | `hooks/use-visible-interval.ts` is used by 4 files; voice-bot code added since then polls with raw `setInterval` (FE-23) |
| P10 | Lead page fetches tasks twice; no prefetch | **STILL OPEN** | `leads/[id]/page.tsx:118` fetches `/tasks?leadId=` for the count; `components/tasks/related-tasks-panel.tsx:130` fetches again and `:153` fetches `/users` again; no prefetch anywhere |
| F1 | No shared data-loading hook; races | **STILL OPEN** | 203 files fetch in effects; stale-response protection in about 25 files; `setLoading(true)` 136 (was 132) |
| F3 | Untyped API data, duplicated types | **STILL OPEN** | `lib/api.ts:20` `apiFetch<T = any>`; 66% of calls untyped; `User` in `types/auth.ts:1` (with `[key: string]: any` at `:18`) and `types/user.ts:30`, plus `bulk-assign-manager-dialog.tsx:23`; `UserOption` ×5, `Team` ×4, `Role` ×3, `Task` ×2 |
| F4/Q1 | Lint rules switched off | **STILL OPEN** | `eslint.config.mjs:17-32`: 13 rules off. Turning them on gives 3,970 warnings (1,850 frontend). 5 rule-skip comments are now stale |
| F5 | About 2,000 lines of unused components | **STILL OPEN** | The same set is still present: 19 files, ~2,219 lines (Dead code below) |
| F6 | Filters, paging and tabs not in the address | **PARTLY** | Leads keeps `q`, `view` and `sort` in the address (`leads/page.tsx:58-60`), but advanced filters are read once into local state (`:66,93-99,166`) and paging is local (`:73`). Cases keeps everything local (`cases/page.tsx:58`) |
| F7 | List-page setup copied 4 times; score cell duplicated | **STILL OPEN** | `BAND_DOT` plus the score cell are duplicated in `leads/columns.tsx:49-79` and `opportunities/page.tsx:64-67,322`; paging, selection, select-all and bulk-assign state are still per page (FE-12) |
| F8 | Searches on every keystroke | **FIXED** | `settings/security/audit-log/page.tsx:95-100,112-130` debounces and uses a sequence guard |
| F9 | Very large files | **STILL OPEN** | Sizes unchanged or larger (table below) |
| F11 | Hand-made headings, tables and dialogs | **PARTLY** | 16 pages use a raw `<h1>` (some are public pages, where that's acceptable); 31 files use raw `ui/table` (was 27); 10 raw `<Dialog>` (was 11) |
| F12 | Local status-colour maps | **STILL OPEN (grew)** | ~26 local maps (was 14), e.g. `settings/integrations/marketplace/page.tsx:87,179,187,195`, `platform-admin/marketplace/page.tsx:83,91`, `reports/_components/inbuilt-reports-section.tsx:22-27` (raw `green-600`/`amber-600`/`blue-600`) |
| F13 | Two money formatters; ₹ hard-coded | **PARTLY** | `lib/utils.ts:15` now delegates to `formatMoney`. ₹ is still hard-coded in `payouts/partner-payouts.tsx:438,499,573,593`, `my-points/page.tsx:186` and `settings/rewards/commission-rules/page.tsx:214` |
| F14 | console calls, local relative time, `window.confirm` | **STILL OPEN** | 21 frontend console calls; a local `relativeTime` at `views/page.tsx:1096-1105` duplicates `formatWorkspaceRelativeTime` (`lib/date-format.ts:259`); `window.confirm` at `components/ai/ai-assistant-panel.tsx:90` |
| Q5 | Unused libraries | **STILL OPEN** | `js-cookie`, `jwt-decode`, `radix-ui`, `react-colorful` and `react-day-picker` have 0 importers. New: `@radix-ui/react-visually-hidden` (0) and `@types/js-cookie`. `date-fns` is used in 1 file |
| Q7 | TypeScript strictness | **STILL OPEN** | `tsconfig.json` has `strict` only; `noUncheckedIndexedAccess` gives 885 errors |

---

## Findings (most severe first)

### FE-1 · High · In-memory caches survive sign-out, sign-in and impersonation, so the previous workspace's data can show to the next user

**Evidence**
- `hooks/use-lead-statuses.ts:27-43`: a module-level `snapshot`, loaded once per JS lifetime and never reset.
- `lib/views-metadata-cache.ts:8-30`: a module `Map` keyed `"users"`, `"teams"`, `"roles"`, `"custom-fields:LEAD"` and so on (`components/views/save-view-dialog.tsx:202-223`, `views/page.tsx:212-215`, `components/common/custom-field-columns.tsx:17`, `custom-field-list.tsx:22`), with a 5-minute TTL and no workspace or user in the key.
- `components/forms/contextual-forms-panel.tsx:66-97`: `formsCache` is keyed by placement only, with no TTL and no invalidation.
- None of these is cleared on identity change:
  - Sign-out is a client navigation (`providers/auth-provider.tsx:85-90`, `router.push('/login')`).
  - Sign-in is `login()` then `router.push` (`app/login/page.tsx:45-57`).
  - Starting impersonation is `login(); router.push('/dashboard')` (`platform-admin/tenants/[id]/page.tsx:396-399`), and exiting is the same (`layout/impersonation-banner.tsx:29-31`).
  - The `generation` re-key (`auth-provider.tsx:70-83,101`) remounts React state but not module state.

**Impact**
- On a shared or kiosk machine (counselling centres, common in this market), user B signing in within 5 minutes in the same tab sees workspace A's user names and emails in the Smart View pickers, A's custom-field labels and columns on lists, A's lead-status labels, and A's contextual forms.
- A platform admin impersonating tenant X after visiting tenant Y sees Y's metadata.
- New forms published in a session never appear until a full reload.
- In a multi-tenant product this is a confidentiality defect and will be found by any buyer's security review.

**Fix**
- One cache layer (FE-2) whose keys include `tenantId:userId`, cleared on every identity change.
- Until then, export `reset()` from each of the three caches and call them from `AuthProvider` whenever `identity` changes and on logout.
- Or make logout, login and impersonation do a full document navigation (`window.location.assign`), as impersonation exit already does on failure.

**Effort** S (stop-gap) / M (proper)

### FE-2 · High · The agreed data-cache decision (TanStack Query) was never implemented; 203 files fetch ad hoc

**Evidence**
- No `@tanstack/react-query` in `package.json`, no `useQuery` anywhere.
- 221 files call `apiFetch`, 203 of them from `useEffect`; 136 `setLoading(true)`, 513 `Array.isArray` guards.
- Shared lists are refetched by every consumer: `/users` 29 calls in 28 files (for example `leads/page.tsx:150`, `tasks/page.tsx:227`, `cases/page.tsx:75`, `related-tasks-panel.tsx:153`, `views/page.tsx:212`), `/teams` 25, `/opportunity-types` 21, `/custom-fields` 18, `/lead-lists` 15, `/roles` 14, `/sales-groups` 13.
- `RecordPicker` for users downloads the whole user list on open, again on each debounced keystroke, and again per mounted picker just to resolve a label (`components/common/record-picker.tsx:33-41,49-51,99-111`).
- Three home-grown caches with different semantics: TTL map (`views-metadata-cache.ts`), external store (`use-lead-statuses.ts`), and a permanent map (`contextual-forms-panel.tsx`).
- The views page fetches `/auth/me` again although `AuthProvider` already has it (`views/page.tsx:211`).

**Impact**
- Duplicate traffic counts against the per-user rate limit.
- Inconsistent loading and error handling on every page.
- No retry, no focus refetch, no request de-duplication.
- Every new page copies the pattern again, which is the largest single source of the copied boilerplate measured here.

**Fix**
- Adopt TanStack Query as decided:
  - a `QueryClientProvider` in the dashboard layout, with the query key prefixed by `tenantId:userId`;
  - typed hooks `useUsers`, `useTeams`, `useRoles`, `useOpportunityTypes`, `useLeadLists`, `useSalesGroups`, `useCustomFields(objectType)`, `useLeadStatuses`;
  - `useInfiniteQuery` / `keepPreviousData` for lists;
  - `useMutation` with optimistic updates for status changes.
- Migrate list pages first, then pages as they are touched.
- Delete the three ad-hoc caches.

**Effort** M to set up plus shared hooks; L to migrate everything

### FE-3 · High · API data is effectively untyped; entity types are duplicated and diverge

**Evidence**
- `lib/api.ts:20`: `apiFetch<T = any>`. About 670 of ~1,018 calls get `any` (487 without a type argument, 183 with `<any…>`); 168 `useState<any`; 1,286 `any` tokens in the frontend; ESLint counts 1,368.
- `types/auth.ts:1-19`: `User` carries `[key: string]: any` (L18) and JWT leftovers (`sub`, `iat`, `exp`, L3,10-11), so every `user.x` type-checks.
  - That is why `(user as any)` appears 56 times, for example `layout/maintenance-banner.tsx:17,28` and `auth/feature-gate.tsx:82`.
  - `useModuleAccess` casts `user as any` twice (`hooks/use-module-access.ts:11-13`).
- A second `User` lives in `types/user.ts:30`, and a third in `settings/access/users/bulk-assign-manager-dialog.tsx:23`.
- `UserOption` is redefined in 5 files: `tasks/page.tsx:81`, `tasks/queues/page.tsx:22`, `tasks/related-tasks-panel.tsx:65`, `marketplace/record-access-panel.tsx:25`, `views/view-row-actions.tsx:17`.
- `Team` is defined 4 times (`types/user.ts:56`, `invite-user-dialog.tsx:36`, `edit-user-dialog.tsx:39`, `tasks/queues/page.tsx:21`); `Role` 3 times (`types/user.ts:16`, `roles-panel.tsx:18`, `role-dialog.tsx:25`); `Task` twice (`tasks/page.tsx:45`, `related-tasks-panel.tsx:21`).
- No response types are shared with the 663 route handlers.
- `src/types/automation.ts` and `automation-v2.ts` are never imported.

**Impact**
- API shape changes break silently at run time. Refactors are risky.
- The 513 `Array.isArray` guards exist because the shapes are unknown.
- Reviewers buying the code will read this as low engineering maturity.

**Fix**
- Change the default to `T = unknown`.
- Add a typed endpoint map (`Endpoints['/users']['GET'] → UserSummary[]`), generated from, or shared with, the zod schemas the routes already use (zod 4 is a dependency).
- One `src/types/entities.ts` (UserSummary, Team, Role, Task, Lead, Opportunity, Case).
- Remove the `User` index signature and add the real fields (`maintenanceActive`, `moduleEntitlements`, `features`, …).
- Burn down with an ESLint ratchet (FE-4).

**Effort** M (contract and core types) / L (burn-down)

### FE-4 · High · The lint gate reports zero because the rules that catch real bugs are off

**Evidence**
- `eslint.config.mjs:17-32` switches off `no-explicit-any`, `no-unused-vars`, `exhaustive-deps`, `set-state-in-effect`, `immutability`, `purity`, `refs`, `use-memo` and `alt-text`, among others; `reportUnusedDisableDirectives: "off"` (L13).
- With them on there are 3,970 warnings, 1,850 of them frontend. Examples of real defects they surface:
  - **Use-before-declare** (`react-hooks/immutability`, 9). An effect calls a function declared later in the component: `settings/integrations/use-integrations-settings.tsx:153` (`fetchData` declared at `:235`, with `[]` deps, so it closes over first-render `telephonyEnabled` and `dataPlatformEnabled`, `:244,257`), `settings/security/privacy-requests/page.tsx:69`, `platform-admin/{rate-limits:33, security-policies:110, usage:56}`, `components/common/record-preview.tsx:40`, `components/admin/features-dialog.tsx:67`.
  - **Impure render** (`purity`, 10): `Date.now()` in render in `platform-admin/tenants/[id]/page.tsx:156,258,752,793`, `settings/security/api-keys/page.tsx:204`, `tasks/queues/page.tsx:230`, `next-best-action/nba-panel.tsx:69`, `voice-bots/builder/calls-panel.tsx:140`.
  - **Missing dependencies** (21), e.g. `components/forms/public-form-renderer.tsx:86,139,168` (draft key and visibility memo can go stale on the public form), `views/page.tsx:259`, and `settings/access/users/page.tsx:270` (stale `resetUserMfa` in a memoised column).
  - **set-state-in-effect** (255): the effect-fetch pattern of FE-2.
  - **Unused code** (135 vars frontend; `tsc --noUnusedLocals` gives 103).
- 5 `eslint-disable` comments are now stale: `call-center/campaigns/[id]/page.tsx:47`, `lists/page.tsx:108`, `settings/calling/campaigns/page.tsx:249`, `dashboard-manager.tsx:153,1136`.

**Impact**
- CI's lint step gives false assurance.
- The bug classes above ship unnoticed, and new code keeps adding `any`.

**Fix**
- Turn the rules back on as `warn` (`no-explicit-any` and `set-state-in-effect` included) and switch `reportUnusedDisableDirectives` back on.
- Add a ratchet: commit a baseline count per rule and per file (e.g. `eslint --format json` and a small script in CI) that fails when a count rises.
- Promote `immutability`, `purity`, `refs` and `exhaustive-deps` to `error` after fixing their ~43 frontend hits (about a day).

**Effort** S (ratchet) + M (fix the ~43 hook errors)

### FE-5 · High (at scale) · Smart Views downloads up to 5,000 records per tab and filters in the browser, in the browser's time zone

**Evidence**
- `views/page.tsx:108-110`: `PAGE_SIZE = 500`, `ROW_CAP = 5000`.
- `fetchAllPages` (`:971-985`) loops sequentially (`await` in a `for` loop), so up to 10 requests per tab, one after another.
- `loadRecords` (`:285-327`) does this for every tab in parallel, then runs `applySmartViewFilters` on the client (`:314`).
- Date tokens (`__DATE_TODAY__`, `THIS_WEEK`, `LAST_7_DAYS`…) are evaluated with `setHours(0,0,0,0)` and `getDay()` in the **browser's** time zone (`components/views/smart-view-filtering.ts:62-87`), while the server, reports and the filter bar use the workspace zone (wave 3, B19).
- The page also refetches `/auth/me` (`:211`) and the user list.
- Server-side tabs exist (`isServerTab`, `:299-308`), so the browser path is a fallback, but it is the default for many filter types.

**Impact**
- With a few million leads, a "browser" tab silently checks only the first 5,000 records (it shows a coverage note, but counts and lists are wrong for the view's purpose).
- Each open costs 10 × N heavy list queries (500 rows with joins and custom fields).
- "Today" differs between a counsellor travelling or on a mis-set laptop clock and the workspace.

**Fix**
- Translate every Smart View filter to the server filter grammar already used by lists (`filters=` JSON) and delete the browser path.
- Where an operator isn't supported server-side, add it there.
- Never page through data on the client for filtering.

**Effort** M–L

### FE-6 · High (at scale) · Count and bulk fan-out from list pages

**Evidence**
- Tasks: 6 separate `/tasks?…&limit=1` count calls on every filter or search change (`tasks/page.tsx:127,274-289`), plus the list.
- Opportunities: 4 count calls (`opportunities/page.tsx:58,166-179`) re-run whenever `listParams` changes (search, type).
- Leads: the quick-view counts use one endpoint (`leads/page.tsx:141-147`), which is good, but `previewFilterCount` runs a separate list query (`:174-181`).
- Each count is a `count(*)` with the full record-access predicate over tables that will hold millions of rows.
- Bulk operations still send one request per record:
  - tasks delete with `Promise.allSettled(ids.map(...DELETE))` (`tasks/page.tsx:491`), up to the page size or "all selected";
  - list-member removal (`lists/[id]/page.tsx:169`);
  - partner suspension one after another (`settings/access/partners/page.tsx:99-107`);
  - dashboard layout save, one PATCH per moved widget (`dashboard-manager.tsx:266`).

**Impact**
- Database load grows with the number of open list tabs.
- The per-user rate limit (P3) trips on bulk actions, leaving partial success.
- Slow perceived search on tasks and opportunities.

**Fix**
- One `…/counts` endpoint per module returning all quick-view counts in a single grouped query (as leads already does).
- Bulk endpoints for task delete, list-member remove and partner status.
- A single "save layout" endpoint.
- Debounce counts separately from the list, and skip them when only the page changes.

**Effort** M

### FE-7 · Medium · Stale-response races remain outside the four main lists

**Evidence**
- `cases/page.tsx:88-107`: list fetch with debounced search, three filters and paging, but no abort or sequence guard. A slow older response overwrites a newer one.
- `lists/[id]/page.tsx:80-110`: two debounced searches, no guard.
- `components/detail-shell/record-activity-feed.tsx:54-80`: no guard when the filter or record changes.
- Audit-log comments (`settings/security/audit-log/page.tsx:102-110`): switching rows quickly shows the previous row's comments.
- Dashboard cross-filter (`components/dashboard/widget-library.tsx:211-234`): `fetchData` re-runs on filter change with no abort.
- `useAbortableRequest` is used only by 5 files.

**Impact**
- Wrong rows shown for the current filter, which is a trust problem in a CRM.
- Wasted requests.

**Fix**
- Comes free with FE-2 (query keys).
- Meanwhile, apply `useAbortableRequest` to these five places.

**Effort** S

### FE-8 · Medium · `useUrlState` makes every deep-linked list fire twice and patches `window.history` globally

**Evidence**
- `hooks/use-url-state.ts:38-43`: state starts at `fallback` and the real URL value is set in an effect.
  - The page's own fetch effect runs in the same commit with the fallback, then again with the URL value. The first request is aborted on the client, but the server still runs it.
  - Leads does the same for advanced filters (`leads/page.tsx:66,93-99`).
- `:14-25`: global monkey-patching of `history.pushState` / `replaceState` (`window.__appHistoryWatched`) to emit a custom event. This bypasses Next's `useSearchParams` and is fragile across Next upgrades.
- `:36`: a memo dependency that the React Compiler rule rejects (`react-hooks/use-memo`).

**Impact**
- Every shared or bookmarked list link costs two full list queries plus counts.
- A brief flash of unfiltered data.
- A global side effect on browser APIs.

**Fix**
- Read the initial value synchronously from `useSearchParams()` (wrap the dashboard page area in `<Suspense>`, which the App Router supports).
- Write through `router.replace`.
- Drop the history patch.
- Put advanced filters and page in the same hook (completes F6).

**Effort** S–M

### FE-9 · Medium · Every page is a client component; the shell and public pages carry the whole signed-in app

**Evidence**
- 110 of 113 pages start with `"use client"`, and 378 of 412 frontend files do.
- The root layout wraps every route, public ones included, in Auth, GeneralSettings, Notification, InboundCallPopup, Dialogs, Tooltip and ColorTheme providers (`app/layout.tsx:44-61`).
- `AuthProvider` calls `/api/auth/me` on every page load, including anonymous public forms (`providers/auth-provider.tsx:31-56`).
- The dashboard shell renders only a placeholder until mounted and authenticated (`components/layout/dashboard-layout.tsx:72-80`).
- Public form pages are 7-line client wrappers (`app/f/[slug]/page.tsx`, `app/public-form/[id]/page.tsx`) that fetch from the browser (`hooks/use-public-resource.ts`), so embedded forms have no server-rendered HTML and no per-form metadata.

**Impact**
- Slower first paint on every navigation, and especially for embedded lead forms on customers' websites, where lead capture conversion depends on it.
- An extra request per anonymous visitor.
- No SEO or share title for forms.

**Fix**
- Route groups: `(public)` with a minimal layout (theme only), and `(app)` with the providers.
- Server-render public forms: fetch the form definition in a server component, then hydrate the client renderer, with `generateMetadata`.
- Make the dashboard shell a server component that reads the sidebar state from a cookie (P6).
- Move providers into the `(app)` layout.

**Effort** M

### FE-10 · Medium · Bundle and request weight: few dynamic imports, header pulls form code into every page, record pages fire 20+ requests

**Evidence**
- Only 2 `next/dynamic` imports in the app.
- `layout/header.tsx:27-29` statically imports `CreateLeadDialog`, `CreateOpportunityDialog` and `CreateActivityDialog`, always mounted (`:230-249`) though closed. These pull `ContextualFormsPanel` (695 lines), `DynamicFormRenderer`, react-hook-form, `opportunity-form` (246 lines) and `activity-form` (302 lines) into every dashboard route's bundle.
- `leads/[id]/page.tsx:3-46` statically imports about 25 panels. 17 of them fetch on mount (per-file `apiFetch` counts: `contextual-forms-panel` 7, `related-tasks-panel` 7, `consent-card` 5, `predictive-score` 4, `ai-assistant-panel` 4, `record-activity-feed` 4, `nba-panel` 3, `call-recordings-panel` 3, `call-with-voice-bot` 3, …), plus the page's own 3 (`:115-119`).
  - Tasks for the lead are fetched twice (page `:118`, panel `related-tasks-panel.tsx:130`), and `/users` again (`:153`).
- `next.config.ts:76-86` still lists six `@mui/*` packages in `transpilePackages` (none is installed or imported), plus an empty `optimizePackageImports`. The CSP comment (`:23`) still justifies `'unsafe-inline'` styles by "MUI/Emotion" that no longer exist.
- The build uses `next build --webpack` (`package.json` scripts), so it doesn't get Turbopack's defaults.

**Impact**
- Larger JS for every page.
- The lead record (the most-used page) opens with a request burst that, with the per-user rate limit, contributes to 429s.
- Stale config misleads maintainers.

**Fix**
- `dynamic()` the three header dialogs (render only when `open`).
- Lazy-load secondary record panels (AI assistant, voice bot, call scripts, recordings, history, communication events) on tab or section open.
- Return counts with the record (P10).
- Remove the MUI entries and the stale CSP rationale.
- Measure with `@next/bundle-analyzer` before and after.

**Effort** S–M

### FE-11 · Medium · Giant files mixing many concerns (F9)

See the "Largest files and what to split" table below.
- The worst offenders hold 47–65 `useState` hooks in one component or hook (marketplace page 65, `use-integrations-settings` 60, `use-automation-builder` 58, `dashboard-manager` 47).
- `step-settings-dialog.tsx:19` destructures 41 values from a god-object prop `s: AutomationBuilder`, so every keystroke in the builder re-renders the whole dialog tree.
- `use-integrations-settings.tsx:235-270` loads webhooks, CSV jobs, templates, telephony, call logs, the do-not-call list, teams, messaging and external integrations up front for one settings page, even when only one section is shown.

**Impact**
- High change risk, merge conflicts, re-render cost, and these files can't be tested in isolation.

**Fix**
- Split per tab or section into its own component with its own query hooks.
- Move dialogs into their own files.
- Keep pure helpers (`settingsFromForm`, `summarizeFormChanges`, flow ordering) in tested `lib` modules.

**Effort** L (incremental)

### FE-12 · Medium · Copy-pasted list-page logic and widgets bypassing shared components (F7, F11, F12)

**Evidence**
- Leads, opportunities, activities, tasks and cases each own `paginationModel`, selection, `isAllSelected`, filter-group parsing and bulk-assign state:

  | Page | `paginationModel` | selection | `bulkAssign` |
  |---|---|---|---|
  | leads | 5 | 6 | 9 |
  | opportunities | 6 | 6 | 9 |
  | tasks | 6 | 7 | – |

  (counts are grep hits)
- The cases list has no URL state and no abort (`cases/page.tsx:58-107`).
- The score cell and `BAND_DOT` are duplicated (`leads/columns.tsx:49-79`, `opportunities/page.tsx:64-67,322`).
- 18 files hand-build user `<Select>`s from `users.map(...)` (e.g. `leads/page.tsx`, `cases/page.tsx`, `reports/_components/report-filter-bar.tsx`, `views/save-view-dialog.tsx`), while `RecordPicker` (9 users) exists.
- ~26 local status or tone maps (examples in F12 above), including raw palette colours in `inbuilt-reports-section.tsx:22-27`, versus `StatusBadge` / `lib/display/status.ts`.
- `DataTable` 17 vs raw `ui/table` 31 files.
- Two create-tenant dialogs (`components/admin/create-tenant-dialog.tsx`, unused, and `app/platform-admin/tenants/create-tenant-dialog.tsx`).
- `TimeZoneSelect` 2 users vs 3 hand-rolled zone lists.

**Fix**
- A `useListPage({ module, defaultSort })` hook: URL state, paging, selection, select-all-matching, counts, plus `<BulkAssignDialog>` and `<ScoreCell>`.
- A `<UserSelect>` built on the cached `useUsers`.
- Register every status kind in `lib/display/status.ts` and use `StatusBadge`.
- Migrate the 31 raw tables as touched.

**Effort** M

### FE-13 · Medium · Form handling is inconsistent

**Evidence**
- react-hook-form with zod is used in 12 files (mostly Settings › Access); 27 files submit hand-rolled `useState` forms with ad-hoc validation (e.g. `cases/page.tsx:64`, `settings/rewards/gamification/page.tsx:131,141`, `marketing/page.tsx:541`).
- The shadcn `Form` primitive (`components/ui/form.tsx`) is used by one file (`app/bootstrap/page.tsx`).
- `activity-form.tsx:32-38,223-226` converts `datetime-local` with the browser's zone (`new Date(raw).toISOString()`), while `lib/date-format.ts:127,190` provides workspace-zone helpers used by only 3 files.

**Impact**
- Validation messages, dirty-state, disable-while-saving and error placement differ screen to screen (design standard §5 requires field-level persistent errors).
- Duplicated validation logic that drifts from the server's zod schemas.

**Fix**
- Standardise on react-hook-form, zod and the `Form`/`FormField` primitives.
- Share zod schemas between route and form where they exist.
- Migrate dialogs as touched; start with create and edit dialogs for core records.

**Effort** M (pattern) / L (migration)

### FE-14 · Medium · Error handling: silent failures, raw server messages, no retry or offline strategy

**Evidence**
- 105 silent `.catch(() => undefined/null/[])`. For example, the leads page's user and list loads (`leads/page.tsx:149-157`) fail quietly, leaving the bulk-assign picker empty with no explanation.
- 304 of 510 `toast.error` calls show `error.message` directly.
- `apiFetch` (`lib/api.ts:82-139`):
  - maps statuses through `getUserFriendlyError`, but the original error object is a hand-built `any` with no class or type (`:14-17,132-138`);
  - on 401 it does a hard navigation (`:87-92`), losing unsaved form input with no warning;
  - has no retry or back-off for idempotent GETs, and no offline detection (`navigator.onLine`);
  - has a fixed 30 s timeout for all calls (`:63-67`), including exports and imports.
- Auth and notifications bypass `apiFetch` with raw `fetch` (`providers/auth-provider.tsx:33,87`, `notification-provider.tsx:35`). 21 raw `fetch(` calls in the frontend in total (e.g. `platform-admin/usage/page.tsx`, `components/admin/features-dialog.tsx`, `voice-bots/builder/voice-select.tsx`).

**Fix**
- A typed `ApiError` class.
- Retry GETs (TanStack Query gives this).
- An inline error with retry for failed option lists.
- Before the 401 redirect, run the unsaved-changes guard (`hooks/use-unsaved-changes-guard.ts` exists).
- An offline banner.
- Route all calls through `apiFetch`.

**Effort** M

### FE-15 · Medium · Dead code and dependencies (F5, Q5)

**Evidence**
- 19 never-imported files, ~2,219 lines (table below).
- Unused deps: `js-cookie`, `jwt-decode`, `radix-ui`, `react-colorful`, `react-day-picker`, `@radix-ui/react-visually-hidden`, `@types/js-cookie`.
- Stale MUI config (FE-10).
- `lib/db/access-mode.ts` is unused.

**Impact**
- Buyer due diligence reads dead code as debt.
- Larger install and audit surface.
- `js-cookie` and `jwt-decode` hint at a client-side token model that no longer exists.

**Fix**
- Delete them (or wire `custom-fields-card` and the pickers where Part A needs them).
- Add `knip` (or `ts-prune` plus `depcheck`) to CI.

**Effort** S

### FE-16 · Medium · Time zones and internationalisation

**Evidence**
- Browser-zone date logic, while the workspace zone is the rule:
  - `smart-view-filtering.ts:62-87` (FE-5);
  - `settings/my-activity-tab.tsx:33-36` (`startOfTodayIso` in local time);
  - `timeline/timeline.tsx:23-31` ("Yesterday" from a local `setDate`);
  - `activities/activity-form.tsx:32-38,226`;
  - `reports/_components/report-annotations-section.tsx:40` (default date from UTC `toISOString().slice(0,10)`);
  - `platform-admin/tenants/[id]/page.tsx:57`;
  - the audit-log date filters (`settings/security/audit-log/page.tsx:124-125`, `new Date(input).toISOString()`, which is UTC midnight).
- **The Workspace › Language setting does nothing**: it is saved (`settings/workspace/page.tsx:113-118`) and cached (`lib/date-format.ts:9,95`), but no formatter or string reads it. There is no i18n framework, and all UI strings are hard-coded English JSX.
- Locales are fixed in the helpers: `en-IN` for dates (`date-format.ts:216,230,250,281`), `en-US` for compact money and percent (`display/format.ts:50,68`).
- 83 locale-less `toLocaleString()` calls (browser locale; e.g. `voice-bots/dashboard-panel.tsx` 13, `my-points/page.tsx` 8).
- ₹ hard-coded in money output (F13).
- `formatMoney` re-reads and parses localStorage on every call (`display/format.ts:9-16,26`).

**Impact**
- For an India-first product with INR this is acceptable for launch. But a visible Language dropdown that does nothing will be raised by buyers, and mixed zones give off-by-one-day bugs for users whose laptop zone differs (travel, VMs, mis-set clocks).

**Fix**
- Hide the Language field until i18n exists, or adopt `next-intl` with message extraction.
- Route all date math through workspace-zone helpers: add `workspaceStartOfDay` / `addWorkspaceDays`, and a lint rule banning `getHours`, `setDate` and `toLocale*` outside `lib/date-format.ts` and `lib/display`.
- Replace `toLocaleString()` with `formatCount` / `formatMoney`.
- Cache the parsed display settings (`useSyncExternalStore` already exists in `date-format.ts`).

**Effort** S (hide, helpers) / L (real i18n)

### FE-17 · Medium · Loading UX is still inconsistent (P8)

**Evidence**
- 25 pages and 36 files render "Loading…" text; 23 pages use skeletons.
- `loading.tsx` exists only at `app/dashboard/loading.tsx`, and since pages are client components it shows only while route code loads, not while data loads.
- `platform-admin` has no `loading.tsx`.

**Fix**
- `PageSkeleton` / `TableSkeleton` (`components/common/skeletons.tsx` exists) in every list and settings page.
- With TanStack Query, `isPending` maps directly to them.

**Effort** S–M

### FE-18 · Low · Next.js 16 conventions not followed

**Evidence**
- `error.tsx` files (`app/error.tsx`, `app/dashboard/error.tsx`, `app/platform-admin/error.tsx`, `global-error.tsx`, via `components/app-states/route-error.tsx:13-30`) use `reset`. The bundled docs (`node_modules/next/dist/docs/01-app/03-api-reference/03-file-conventions/error.md:117-157,331`) say `retry` (stable since 16.3) should be used in most cases, because `reset` re-renders without re-fetching.
- There is only one `not-found.tsx` (root), so a missing record inside the dashboard can't use `notFound()` to render within the shell.
- Titles are set client-side via `document.title` (`app-states/page-title.tsx:16-18`), and there is no `metadata` per route (only the root layout and not-found export metadata).

**Fix**
- Switch to `retry`.
- Add `app/dashboard/not-found.tsx` and use `notFound()` on 404s from record fetches.
- Add static `metadata` titles from server layouts.

**Effort** S

### FE-19 · Low · Context values not memoised; side effect during render

**Evidence**
- `AuthProvider` builds a new `value` object every render (`auth-provider.tsx:93-100`) for 52 `useAuth` consumers. `NotificationProvider` does the same (`notification-provider.tsx:159-166`) and recreates its handlers on every render. (`DialogsProvider` is memoised correctly, `dialogs-provider.tsx:20`.)
- `setStorageUserScope(...)` runs during render (`auth-provider.tsx:29`).
- `login`/`logout` are recreated each render.

**Fix**
- `useMemo` / `useCallback`; move the scope set into the identity effect (or a `useSyncExternalStore`).

**Effort** S

### FE-20 · Low · Design-system drift in charts and colours

**Evidence**
- `opportunities/opportunity-stage-analytics.tsx:32,69,75` uses the recharts demo palette (`#0088FE`, `#00C49F`, …) and `#888888` axes, while `--chart-1..8` tokens exist (`app/globals.css:98-105,510+`). These don't follow theme or dark mode.
- 58 raw palette classes in 25 files: `views/page.tsx` 6, `inbuilt-reports-section.tsx` 6, `audit-log/page.tsx` 4, `leaderboard/page.tsx` 3.
- The 112 hex colours are mostly legitimate swatch lists (the opportunity and activity type dialogs).
- Only 13 `dark:` variants, so any raw palette class is a dark-mode risk.

**Fix**
- Use `var(--chart-n)` in recharts.
- Replace the palette classes with status tokens.
- Add a lint rule (e.g. `eslint-plugin-tailwindcss` `no-arbitrary-value`, or a regex rule) banning raw palette classes outside `components/ui`.

**Effort** S

### FE-21 · Low · Console noise and leftover debug code (F14)

**Evidence**
- 21 frontend `console.*` calls, e.g. `dashboard-manager.tsx:339,365,1195`, `use-automation-builder.tsx:150`, `search/global-search.tsx:160`, `providers/auth-provider.tsx:39`.
- `route-error.tsx:20` logs the full error object in production in addition to `reportClientError`.

**Fix**
- `no-console: warn`, allowing only `lib/client-error-reporting.ts`.

**Effort** S

### FE-22 · Low · Lead-status cache and `useLeadStatuses` are not tenant-aware, and statuses fall back to hard-coded defaults on error

**Evidence**
- `hooks/use-lead-statuses.ts:19-25,36-40`: on fetch failure the snapshot keeps the 5 built-in statuses and marks itself loaded, so a workspace with custom statuses silently sees wrong labels and categories until reload (in addition to FE-1).

**Fix**
- Surface the error, retry, and key by tenant.

**Effort** S

### FE-23 · Low · Voice-bot screens poll without the visibility guard (P9 regression)

**Evidence**
- Raw `setInterval` at `voice-bots/builder/calls-panel.tsx:74` (every 4 s while any call is live) and `:198` (every 4 s for as long as the call sheet is open, even after the call ended), and `knowledge-panel.tsx:68` (every 2.5 s while processing).

**Fix**
- `useVisibleInterval`; stop when the call reaches a terminal status.

**Effort** S

### FE-24 · Low · Duplicate and legacy utility code

**Evidence**
- `lib/utils.ts:9-17` keeps `getWorkspaceCurrency` / `formatCurrency` "for existing callers" alongside `lib/display/format.ts`.
- `payouts/payout-actions.tsx` `formatPayoutAmount` forces INR.
- A local `relativeTime` (`views/page.tsx:1096-1105`).
- 12 local `formatX` helpers (`formatValue` twice in voice-bot builder files: `calls-panel.tsx`, `test-call-dialog.tsx`; `formatBytes`, `formatAge`, `formatWait`, …), some of which belong in `lib/display`.
- `lib/animations.ts` (unused) duplicates `lib/motion.ts`.

**Fix**
- Fold them into `lib/display` and delete the legacy exports.

**Effort** S

### FE-25 · Low · Large in-memory lists rendered without virtualisation

**Evidence**
- No virtualisation anywhere.
- The opportunity board renders up to 500 dnd-kit cards (`opportunities/page.tsx:144,558-560`). It does say when truncated, which is good.
- Smart Views can hold 5,000 records per tab in memory and re-filter them on change (`views/page.tsx:525-558`; eslint flags an unstable `activeRecords` dependency at `:525`).

**Fix**
- `@tanstack/react-virtual` for the board columns.
- Server-side views (FE-5).

**Effort** S–M

---

## Duplication inventory

| Kind | Item | Copies | Files |
|---|---|---|---|
| Type | `User` | 3 | `types/auth.ts:1`, `types/user.ts:30`, `settings/access/users/bulk-assign-manager-dialog.tsx:23` |
| Type | `UserOption` | 5 | `tasks/page.tsx:81`, `tasks/queues/page.tsx:22`, `components/tasks/related-tasks-panel.tsx:65`, `components/marketplace/record-access-panel.tsx:25`, `components/views/view-row-actions.tsx:17` |
| Type | `Team` | 4 | `types/user.ts:56`, `settings/access/users/invite-user-dialog.tsx:36`, `edit-user-dialog.tsx:39`, `tasks/queues/page.tsx:21` |
| Type | `Role` | 3 | `types/user.ts:16`, `settings/access/roles/roles-panel.tsx:18`, `role-dialog.tsx:25` |
| Type | `Task` | 2 | `tasks/page.tsx:45`, `components/tasks/related-tasks-panel.tsx:21` |
| Type | `OpportunityType` | 2 | `types/opportunities.ts:67`, `types/opportunity-types.ts:1` |
| Fetch | `/users` list | 29 calls / 28 files | e.g. `leads/page.tsx:150`, `tasks/page.tsx:227`, `cases/page.tsx:75`, `views/page.tsx:212`, `related-tasks-panel.tsx:153`, `record-picker.tsx:35` |
| Fetch | `/teams` · `/opportunity-types` · `/custom-fields` · `/lead-lists` · `/roles` · `/sales-groups` | 25 · 21 · 18 · 15 · 14 · 13 calls | grep of endpoint literals |
| Cache | ad-hoc module caches | 3 | `lib/views-metadata-cache.ts`, `hooks/use-lead-statuses.ts`, `components/forms/contextual-forms-panel.tsx:66` |
| Hook pattern | effect + `setLoading(true)` + `try/catch` + `Array.isArray` | 203 files | (FE-2) |
| List page | paging, selection, select-all, filter groups, bulk assign | 4–5 | `leads/page.tsx`, `opportunities/page.tsx`, `activities/page.tsx`, `tasks/page.tsx`, `cases/page.tsx` |
| Component | Score cell + `BAND_DOT` | 2 | `leads/columns.tsx:49-79`, `opportunities/page.tsx:64-67,310-330` |
| Component | Create-tenant dialog | 2 | `components/admin/create-tenant-dialog.tsx` (dead), `app/platform-admin/tenants/create-tenant-dialog.tsx` |
| Component | User picker | 18 hand-built `users.map` selects vs `RecordPicker` (9) | e.g. `leads/page.tsx`, `opportunities/page.tsx`, `cases/page.tsx`, `cases/[id]/page.tsx`, `reports/_components/report-filter-bar.tsx`, `custom-report-builder.tsx`, `views/save-view-dialog.tsx`, `views/view-row-actions.tsx`, `automations-v2/[id]/step-settings-dialog.tsx`, `settings/automation/assignment-rules/rule-builder.tsx`, `settings/service/desk/page.tsx`, `platform-admin/tenants/[id]/page.tsx` |
| Component | Raw `ui/table` vs `DataTable` | 31 vs 17 | the 31 include `exports/page.tsx`, `marketing/page.tsx`, 6 `reports/_components/*`, 4 `settings/integrations/section-*`, 5 `voice-bots/*`, `platform-admin/{audit-logs,schema-status,marketplace,tenants/[id]}` |
| Component | Raw `<Dialog>` vs `StandardDialog` | 10 vs 95 | `platform-admin/tenants/create-tenant-dialog.tsx`, `settings/access/roles/templates-panel.tsx`, `views/page.tsx`, `bulk-actions/*` (2, dead), `admin/features-dialog.tsx` (dead), `admin/create-tenant-dialog.tsx` (dead), `search/global-search.tsx`, `data/import-dialog.tsx` (dead), `views/view-row-actions.tsx` |
| Map | Local status / tone colour maps | ~26 | see F12 row and FE-12 |
| Formatter | Money | 2 entry points + 6 hard-coded ₹ outputs | `lib/utils.ts:15`, `lib/display/format.ts:23`; `payouts/partner-payouts.tsx:438,499,573,593`, `my-points/page.tsx:186`, `commission-rules/page.tsx:214` |
| Formatter | Relative time | 2 | `lib/date-format.ts:259`, `views/page.tsx:1096` |
| Formatter | Datetime-local conversion | 2 | `lib/date-format.ts:127,190` vs `activities/activity-form.tsx:32-38` |
| Formatter | Local `formatValue` / `formatX` | 12 | `voice-bots/builder/calls-panel.tsx`, `test-call-dialog.tsx`, `governance/record-history.tsx`, `timeline/timeline.tsx` ×2, `exports/page.tsx` ×2, `call-center/page.tsx`, `tasks/queues/page.tsx`, `views/page.tsx`, `platform-admin/jobs/page.tsx`, `marketplace/app-action-runs-panel.tsx` |
| Motion | animation presets | 2 | `lib/motion.ts`, `lib/animations.ts` (dead) |

## Dead code (never imported anywhere in `src`, `scripts`, `tests`)

| Lines | File |
|---|---|
| 355 | src/components/common/notes-panel.tsx |
| 280 | src/components/admin/create-tenant-dialog.tsx (duplicate of `app/platform-admin/tenants/create-tenant-dialog.tsx`) |
| 229 | src/components/data/import-dialog.tsx |
| 195 | src/components/roles/role-editor-dialog.tsx |
| 171 | src/components/admin/features-dialog.tsx |
| 154 | src/app/dashboard/leads/lead-quick-view.tsx |
| 132 | src/components/bulk-actions/bulk-add-tags-dialog.tsx |
| 115 | src/components/dashboard/analytics-dashboard.tsx |
| 105 | src/lib/animations.ts |
| 99 | src/components/ui/icon-picker.tsx |
| 97 | src/components/bulk-actions/bulk-update-status-dialog.tsx |
| 72 | src/components/ui/color-picker.tsx |
| 69 | src/components/leads/custom-fields-card.tsx |
| 45 | src/types/automation-v2.ts |
| 37 | src/hooks/use-form-schema.ts |
| 25 | src/types/automation.ts |
| 20 | src/lib/undo-toast.ts |
| 10 | src/hooks/use-display-settings.ts |
| 9 | src/lib/db/access-mode.ts |
| **2,219** | **19 files** |

Unused dependencies: `js-cookie`, `jwt-decode`, `radix-ui`, `react-colorful`, `react-day-picker`, `@radix-ui/react-visually-hidden`, and the dev dependency `@types/js-cookie`. Stale config: the `transpilePackages` MUI list in `next.config.ts`.

## Largest files and what to split

| File | Lines | useState | useEffect | apiFetch | any | What it mixes | Split into |
|---|---|---|---|---|---|---|---|
| `settings/integrations/marketplace/page.tsx` | 1,888 | 65 | 1 | 38 | 36 | One component: 3 tabs (My apps, Requests, Catalog, `:848-855`), 30 handlers (`:298-811`) for register, rotate, health, limits, contracts, versions, sync config, field mapping, deliveries, actions, reports, permission changes; ~10 inline dialogs (`:1144`, `:1461` …); 5 local badge maps | `marketplace/{apps-tab,requests-tab,catalog-tab}.tsx`; one dialog file each for register, credentials, sync and mapping, deliveries, actions, reports, versions; `use-marketplace-app(appId)` query hooks; badge maps → `lib/display/status.ts` |
| `components/forms/form-editor.tsx` | 1,793 | 27 | 8 | 16 | 68 | Form serialisation (`:117-258`), dnd-kit canvas (`:401-480,1491-1700`), save/merge logic (`:481-560`), field, tab, section and logic editors (`:641-745`), placement rules (`:745-770`) | `form-editor/{serialise.ts, canvas.tsx, field-inspector.tsx, placement-rules.tsx, use-form-draft.ts}`; serialise and diff as pure tested functions |
| `components/dashboard/dashboard-manager.tsx` | 1,483 | 47 | 12 | 30 | 41 | Tab CRUD, reorder, default (`:373-440`), versioning and deprecation (`:438-492`), saved layouts (`:494-530`), the grid layout engine and legacy-layout migration (`:169-266`), widget delete with undo, version-history dialog (`:810`), add-widget wizard (`:878+`) | `dashboard/{tabs-bar.tsx, layout-grid.tsx, use-dashboard-tabs.ts, version-history-dialog.tsx, add-widget-dialog.tsx, layout-migration.ts}`; one layout-save endpoint |
| `automations-v2/[id]/use-automation-builder.tsx` | 1,260 | 58 | 13 | 27 | 43 | Load and reference data (users, teams, types, lists, playbooks, voice bots), draft/publish model (`:50-58,533-566`), undo/redo (`:669+`), node config editing (`:332-412,798-900`), flow ordering (`:735+`), dirty tracking (`:500`) | `use-builder-reference-data` (cached queries), `use-builder-history` (undo/redo reducer), `use-node-config` (reducer), pure `flow-order.ts`, `serialise-automation.ts`; replace the god object passed to `StepSettingsDialog` (`step-settings-dialog.tsx:19`, 41 fields) with context selectors |
| `settings/automation/lead-scoring/page.tsx` | 1,200 | 26 | 2 | 15 | 1 | 3 tabs: Predictive, Features, Rules (`:460-462`), model versions and promote (`:204-275`), feature catalogue, rule CRUD (`:276-380`), recompute (`:379-430`), score preview (`:1073`) | One file per tab, plus `rule-dialog.tsx` and `score-preview.tsx` |
| `views/page.tsx` | 1,160 | 42 | 11 | 21 | 35 | Saved-view list and CRUD, tab loading (browser and server paths, `:285-400`), deep-link access requests, comments, reorder, rendering, local formatters (`:1096`) | `views/{view-list.tsx, view-tab-content.tsx, use-view-records.ts (server only, FE-5), view-comments.tsx}` |
| `tasks/page.tsx` | 1,058 | 24 | 9 | 18 | 10 | List and board modes, 6-way counts, editor with draft persistence (`:215`), bulk update and delete, queue claim, skip, recurrence | `useListPage` (FE-12), `task-editor-dialog.tsx`, `task-bulk-bar.tsx`, a counts endpoint |
| `settings/rewards/gamification/page.tsx` | 1,049 | 21 | 1 | 16 | 14 | 3 top-level tabs plus 5 settings sub-tabs (`:443-470`), rule and badge dialogs, levels, rewards catalogue, guardrails, participant targeting (`:1013`) | One file per tab and sub-tab; shared `target-checklist.tsx` |
| `automations-v2/[id]/step-settings-dialog.tsx` | 974 | 0 | 0 | 0 | 7 | One dialog rendering every step type's settings from a 41-field prop bag | `steps/{condition,branch,field-update,split,wait,call-voice-bot,…}-settings.tsx` chosen from a registry |
| `settings/integrations/use-integrations-settings.tsx` | 962 | 60 | 2 | 42 | 10 | One hook for webhooks, inbound webhook, CSV imports, telephony, messaging, external integrations, the do-not-call list, connector health; eager loading of all of them (`:235-270`) | One hook per section, loaded when the section opens (`use-webhooks`, `use-csv-imports`, `use-telephony-settings`, …) |
| `components/views/save-view-dialog.tsx` | 924 | 20 | 5 | 15 | 22 | Tab editor, columns, quick actions, count chips, chart, sharing (users, teams, sales groups, roles); 10 reference-data fetches (`:202-223`) | `save-view/{tabs-editor, columns-picker, chips-editor, chart-editor, sharing-panel}.tsx` with cached hooks |
| `marketing/page.tsx` | 845 | 30 | 5 | 19 | 19 | Campaigns, costs (`:541`), journeys and reports in one page | Per-tab files |
| `platform-admin/tenants/[id]/page.tsx` | 839 | 34 | 1 | 20 | 13 | Tenant detail, modules, feature flags, usage, impersonation (`:373-410`), access requests, module health | Per-section files |
| `reports/_components/custom-report-builder.tsx` | 811 | 32 | 5 | 13 | 37 | Report definition, field picker, filter builder, preview, save | `use-report-definition` reducer plus sub-components |
| `settings/service/desk/page.tsx` | 763 | 45 | 8 | 34 | 46 | 11 components in one file (statuses, priorities, queues, types, SLAs, knowledge base) | One file per section |

## Verified good

- **P1 fixed properly.** Identity-based re-key (`auth-provider.tsx:66-83`), and the dashboard waits for auth (`dashboard-layout.tsx:72`).
- **`apiFetch` (`lib/api.ts`)**:
  - honours caller abort signals and separates a timeout from a cancellation (`:29-50,155-181`);
  - clears its timer in `finally` (`:182-185`);
  - surfaces server `reference` ids for 5xx errors (`:131-133`).
- **The main lists (leads, opportunities, activities, tasks)** use `useAbortableRequest`, so the newest response wins.
- **Optimistic updates with rollback and undo** on task completion, lead status and notifications (`notification-provider.tsx:125-143`).
- **Polling is visibility-aware** in core screens (`hooks/use-visible-interval.ts`).
- **Strong adoption of shared building blocks**: `PageHeader` 95 files, `StandardDialog` 95, `useConfirm` 67 (only 1 `window.confirm` left), `ErrorState` 111, `EmptyState` 45; `DialogsProvider` context memoised.
- **Error boundaries** exist at the root, dashboard, platform-admin and global level and report to Sentry via `reportClientError`, without leaking messages (`route-error.tsx`).
- **Design tokens.** Colours are mostly semantic. Only 58 raw palette classes remain, and `bg-white`/`text-black` are essentially absent. Chart tokens exist in `globals.css`. The dark-mode no-flash script is in place (`app/layout.tsx:25-38`).
- **Images.** Only 1 `<img>`, and `next/image` is used where needed.
- **Security-relevant client code is clean**: no tokens in JS (HttpOnly cookie), SSE without a token in the URL (`notification-provider.tsx:56-59`), proxy CSRF check (`proxy.ts:74-86`), sign-in redirect (`proxy.ts:36-50`). `tsc` is clean under `strict`, and there are no `@ts-ignore` / `@ts-expect-error`.
- **Workspace time zone and INR formatting** are centralised in `lib/date-format.ts` and `lib/display/format.ts` and widely used (the remaining exceptions are listed in FE-16).
- **Kanban truncation is disclosed** to the user (`opportunities/page.tsx:560`).
