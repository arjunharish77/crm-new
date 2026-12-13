# Final review: UI / client, contextual prefill, activity history, demo seed

Reviewer area: P1–P14 prefill, A7 history UI and APIs, A8 forms UI and status pickers, A1-14/15 browser caches, D demo seed, settings pages changed in phase A (IP allowlist, MFA enrolment, modules, scoring, case options). Telephony files were not reviewed (out of scope).

What I checked:
- Read every file in scope end to end.
- Ran 25 vitest files in the area: 179/179 pass.
- Ran `scripts/record-feed-smoke.ts` on local Postgres: 66 checks pass.
- Wrote a transitive import scan of every changed or new `"use client"` file. No client component reaches `@/lib/server`, `@/lib/db`, `@/lib/repositories`, `pg` or `node:*`. I checked that the scanner does flag a real server route.
- Probed the A8-12 pattern check by running regexes with tsx.

Counts: **Critical 0 · Important 2 · Minor 10**

---

## Important

### I1. The form pattern safety check (A8-12) lets catastrophic-backtracking patterns through. One submission can freeze the shared Node server for tens of seconds.
**Confidence: high (reproduced).**

- **Where:** `src/lib/forms/form-schema.ts:146-149` (`formPatternProblem`, the `")"` branch).
- **The rule:** a repeated group is refused only if:
  - its content is open-ended (`*`, `+`, `{n,}`), or
  - the repeat after it is *variable* (`repeat.variable && repeat.max > 1`) and the group holds a variable repeat or a `|`.
- **The gap:** a **fixed count** repeat (`{30}`, `{10}`) of a group that holds `?`, `{1,3}` or `|` is accepted. These are the classic exponential shapes.
- **Measured with tsx.** Each pattern below passes `formPatternProblem` and then runs as `new RegExp("^(?:p)$").test(...)`:
  - `(a|aa){30}` on `"a"×45+"b"`: **52 s**
  - `((a?){10}){10}` on `"a"×100+"b"`: **90 s**
  - Counts may go up to 100 (`MAX_REPEAT_COUNT`), and answers to 200 characters, so the real worst case is far beyond these timings.
- **Impact:**
  - The pattern runs in the server's checks, `checkFormValues` → `safePattern` (`form-schema.ts:398-406`). That covers the public, unauthenticated submit route and `/api/form-fills`.
  - It runs on the main event loop, so one bad submission blocks every workspace on the instance.
  - Setting the pattern needs a form admin in *any* workspace. Submitting needs nobody, because the form is public.
  - The same freeze happens in the browser renderer.
- **Fix:**
  - Refuse a repeated group whenever the repeat can match more than once and the group's content is not fixed-width and choice-free. That is: `if (repeat && repeat.max > 1 && (group.openEnded || group.variable || group.choice)) return NESTED_REPEAT;`. Note the `max > 1` test drops the `repeat.variable` condition.
  - Do the same for nested fixed groups. Propagating `parent.variable ||= group.variable` already handles `((a?){10}){10}` once the inner group is refused.
  - Add these two patterns to `tests/form-schema.test.ts`.
  - Stored patterns that now fail the check are "ignored, never run" already, so no migration is needed.

### I2. The new Activity feed API skips the role's **Activities** module permission.
**Confidence: high.**

- **Where:**
  - `src/app/api/records/[entityType]/[entityId]/feed/route.ts`
  - `src/lib/server/record-feed.ts` (`getRecordFeedForUser`)
- **How module access works:** it is enforced per API prefix (`src/lib/module-access.ts` `PERMISSION_MODULES[].apiPrefixes`, applied in `src/lib/server/auth.ts:316`). Activities are gated only under `/api/activities`.
  - The old Activity tab loaded through `/api/activities?...`, so it was gated.
  - The new tab uses `/api/records/...`, which matches no prefix.
  - The route checks only that the record is visible (`assertRecordVisibleForUser`).
- **Impact:** a role set to Activities = "No access" (with Leads read) now gets, for every lead or opportunity it can see:
  - every activity's notes;
  - call facts: From/To numbers, agent, duration, recording link;
  - sent message bodies and recipients;
  - deleted-activity tombstones with their last values.

  Field masking (`maskActivityForUser`) still applies; the module gate does not.
- **Fix:** in `getRecordFeedForUser`, if `!canUseModule(user, "activities", "read")`:
  - drop the `activity` branch and the ACTIVITY tombstone branch, so notes only remain (notes were never module-gated, since `/api/notes` has no prefix);
  - or have the UI show "no access".

  Add a route test with an Activities = none role.

---

## Minor

### M1. History tab: an empty first page hides all older history.
**Confidence: high on the logic; occurrence needs many non-displayable audit rows.**

- **Where:** `src/lib/server/record-history.ts:46-62` and `src/components/governance/record-history.tsx`.
- **What happens:** if the newest 80 audit rows (`HISTORY_WINDOW`) produce no entries, the server returns `{ items: [], nextCursor: <set> }`. Examples of such rows:
  - UPDATE rows that touch only uncatalogued fields (tags, score);
  - no-op saves with a null diff.

  The component then renders "No changes yet" with no "Load older" button, because the button only shows in the non-empty branch.
- **Same mechanism, second case:** when one group fills the whole full window (`keep` becomes 0), the cursor jumps to the end of the window, so that group's rows in this window are never shown.
- **Fix:** loop windows on the server until there are items or the rows run out (or cap at a few windows). In the UI, show "Load older" whenever `cursor` is set.

### M2. Feed and History ignore the workspace phone display format (A7 × A9).
- **Where:**
  - `src/lib/server/record-feed.ts:96-99` (`phone()`)
  - `src/lib/server/change-history.ts:151-153`
- **What happens:** both hard-code `formatPhone(value, "DASHED", ...)`. A workspace that chose E.164 display (A9) still sees dashed numbers in call From/To and in Phone field changes. Everything else follows the setting (A9-15 sweep, global search).
- **Fix:** read `getTenantPhoneSettings(tenantId).phoneDisplayFormat` in `loadHistoryContext`, or send the raw value with a PHONE type and format it in the browser with `displayPhone`.

### M3. Activity feed / History: no request cancellation, so stale filter results can overwrite newer ones.
- **Where:**
  - `src/components/detail-shell/record-activity-feed.tsx` (`load`, `loadOlder`)
  - `record-history.tsx` (same pattern)
- **What happens:** switching chips or date range quickly fires overlapping requests. Whichever answers last wins, so "All" can show the "Calls" result. `loadOlder` can also append a page fetched with the new filter using the old filter's cursor.
- **Fix:** an AbortController or request-id guard in `load`/`loadOlder`, and reset `cursor` when `kind`/`range` change.

### M4. Feed details use `key={field.label}` (`src/components/record-feed/feed-row.tsx`, `details.map`).
Labels are not unique: a custom field named "Notes", "Due" or "To", or two custom fields with the same label. This gives React duplicate-key warnings and possible mis-rendered rows. Use `` `${index}:${field.label}` ``.

### M5. Feed and History print the names of linked records the viewer can't open.
- **Where:** `loadHistoryContext` (`change-history.ts`, the `leads`/`opportunities` queries) loads names for every referenced id with no record scope.
- **Where the names appear:**
  - feed links ("Opportunity: <title>" on a lead's activity);
  - LEAD_REF/OPPORTUNITY_REF changes;
  - "Merged with <name>".
- **Effect:** an OWN/TEAM user sees the title of an opportunity or the name of a lead outside their scope. This is low sensitivity, but it is a leak of record names. Fix: resolve names through the scoped readers, or show "a record you can't open".

### M6. Contextual forms panel: phone detection differs from the shared rules.
- **Where:** `src/components/forms/contextual-forms-panel.tsx:512`.
- **What happens:** it checks `field.mappingKey === "phone" | "lead.phone"`, but fields carry `mapping`, not `mappingKey`. A TEXT question mapped to `lead.phone` renders as a plain input while `checkFormValues` validates it as a phone. The public renderer gets this right via `formFieldKind(...) === 'phone'`.
- **Also:** the phone branch's `<Label>` drops the required " *" marker.
- **Fix:** use `formFieldKind(field) === "phone"` / `isPhoneAnswer(field)`.

### M7. Header "Create case" keeps the previous subject and description across records, and ignores phone review.
- **Where:** `src/components/cases/create-case-button.tsx` and `src/lib/contextual-defaults.ts`.
- **Stale draft:** `CreateCaseButton` stays mounted in the header. `subject`/`description`/`subjectError` are reset only after a successful create. Typing on lead A, cancelling, moving to lead B and opening Create → Case shows A's subject on a case now linked to B.
- **Phone review:** `expandRecordDefaults` copies `row.phone` even when `phoneReviewReason` is set. The lead and opportunity pages pass `null` in that case, so the header path pre-fills a phone that needs review.
- **Fix:** reset the text state on open (or when `relatedLeadId`/`relatedOpportunityId` change), and leave `requesterPhone` out when `row.phoneReviewReason` (or `row.lead.phoneReviewReason`) is set.

### M8. `CreateOpportunityDialog` refetches opportunity types and remounts the form on every parent re-render.
**Pre-existing, but now reached from the header.**
- **Where:** `create-opportunity-dialog.tsx` passes `initialData={defaultLeadId ? { leadId } : {}}`, a new object on each render. `opportunity-form.tsx` has `useEffect(..., [initialData, attempt])`, which sets `loadingOptions` → the form unmounts → typed values are replaced by the draft.
- **Why it matters now:** the header re-renders when `useRecordContext` resolves and on other header state changes, so the dialog can flash "Loading opportunity options…" mid-edit.
- **Fix:** `useMemo` the `initialData`, or depend on `initialData?.leadId` / `initialData?.opportunityTypeId`.

### M9. Dead code.
- **`src/app/dashboard/leads/lead-quick-view.tsx`:** nothing imports it, yet this branch still edited it (+3/−1). Delete it.
- **`contextualRecordDefaults`** (`src/lib/contextual-defaults.ts`): it now only serves as `GlobalSearch`'s fallback when `recordDefaults` isn't passed. The header always passes it, so the fallback is unreachable in the app. Optional cleanup.
- **`src/components/bulk-actions/bulk-update-status-dialog.tsx`** was removed correctly. Only a test asserts that it is absent.

### M10. Demo safety audit doesn't count the new phase-A outbound tables.
**Low risk today.**
- **Where:** `scripts/demo/build.ts` `auditDemoSafety`.
- **What's missing:** it checks WebhookSubscription, AutomationQueue PENDING, the outbox and so on, but not:
  - `WebhookOutbox` rows (A3: automation webhook deliveries go there with no subscription);
  - `AutomationEventBacklog` PENDING rows (0156).
- **Why it's safe today:** the seed creates no webhook step, and automations are created after the records, so neither table gets rows.
- **Fix:** add both counts so the audit stays truthful if the seed changes.

---

## Checked and found OK (no finding)
- **Client/server split:** no client component imports server-only code (transitive scan).
- **Prefill and record access:**
  - `useRecordContext` loads through the normal record APIs (`/leads/:id`, `/opportunities/:id`, `/cases/:id`, `/applications/:id`), which apply scope and masking. Masked fields come back `null` and are left out by `text()`.
  - The state is keyed by `kind:id`, so a previous record's defaults are never returned for a new URL.
  - `/dashboard/applications/numbering` is excluded.
  - Server checks still decide every link: activity links (`assertActivityLinksAllowed`), application options, case type ids.
  - The "case create doesn't check linked-lead visibility" gap is the known Ruling (progress.md:235), so I did not re-flag it.
- **RecordPicker:** shows "Selected record" for an id the user can't read; search goes through the scoped list APIs.
- **Application dialog:** one draft per starting record. `impliedForForm`/`applicationPrefill` never reuse a touched field or another program's opportunity. The header and record pages mount the dialog only while it is open.
- **Feed cursor:**
  - The microsecond `atText` cursor is correct. `createdAt` is `timestamptz` on Activity, Note and AuditLog, and `at time zone 'UTC'` gives true UTC text whatever the session time zone (local is Asia/Kolkata).
  - Ordering is `(at, id)` with `limit + 1`.
  - Tombstones are tenant-filtered. Not scoping them is equivalent to the activity scope here, because any activity linked to a visible record is visible (`applyActivityScopeClause`).
- **History:** hidden fields are filtered per entity and opportunity type; impersonation is shown; the 404 is the same for missing and invisible records.
- **FeedRow accessibility:** the summary is one button, and links sit in a region outside it; `aria-expanded` is set and the region has a label. The `aria-controls` target exists only while open (acceptable).
- **Session caches (A1-14/15):**
  - The registry scope is set during the AuthProvider render, and resets run on sign-out and on identity change.
  - Lead-status, forms and views caches are keyed by scope and drop late responses.
  - The personalization localStorage key is cleared.
  - `useLeadStatuses` has a stable server snapshot.
- **Demo seed:**
  - Remote targets are refused without `--confirm-production`, and the default password is refused off localhost. Both checks run before any write, including the wipe.
  - The wipe deletes only `"tenantId" = <fixed id>` rows after an id + name check.
  - Nullify statements touch only demo rows. UserSession and PasswordHistory are removed by demo user ids only.
  - Ledger triggers are disabled inside a transaction under an exclusive lock, so no other tenant's update can slip past them.
  - Files are removed only after commit, inside the storage root, and never when another workspace's FileObject shares the key.
  - Sending: no providers, message cap 0, draft journey and campaigns, one live create-task automation added after the records, `.example` addresses. The system email path is used only for password and MFA.
- **Settings pages:**
  - Sign-in networks: labels, `aria-describedby`, server-side lockout check, registered in the settings index.
  - MFA enrolment: password step first, state reset on open.
  - Scoring page: model tabs hidden and requests skipped when PREDICTIVE_SCORING is off.
  - Case options route: internal users only, and the module-disabled answer is mapped.
