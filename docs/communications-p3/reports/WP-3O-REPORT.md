# P3 WP-3O (UI and navigation for Communications): report

**Date:** 14 December 2026.

**Scope:** P3_PLAN §5 WP-3O and §18 navigation, owner decision **P3-Q17** (a Communications section with Campaigns, Templates, Senders, Domains and Reports; Journeys stay under Marketing), plus the "WP-3O should…" items in the WP-3A…3M and P2 reports. WP-3G (dry run and cost estimate) had no API, so a small read-only API was built with it (§4).

**State:**
- **Implemented and tested locally:** static-render and unit tests, route tests, and a native check on a disposable PostgreSQL 16.14 cluster in both `ENFORCE_TENANT_RLS` modes (removed afterwards).
- **`npm run build` compiled** (webpack, warnings only, the existing bullmq/valkey ones). **Its type check failed on one error that isn't WP-3O's** (§7).
- **Not** run in a browser (no browser automation here; see the manual checklist, §9). Not normal-dev-applied, deployed or production-activated.
- No git write, no `npm install`, no AWS, VPS or Docker work, **no new dependency**, **no migration**. `apps/unnatividya`, `apps/communications/**`, `packages/communication-contracts/**`, the WP-3J and WP-3N files, `job-registry.ts`, `scripts/worker.ts`, LEDGER and HANDOFF were not touched.
- **Nothing sends.** The only new API is read-only.
- The owner's tenant-branding edits in `NavigationDrawer.tsx` and `settings-pages.ts` (WorkspaceBrand, the Branding & domain entry) are preserved; the navigation change is additive.

## 1. Navigation (P3-Q17)

**Main sidebar: a new "Communications" group** (between "Marketing & automation" and "Insights"), built from one registry, `src/lib/communications-navigation.ts`:

| Item (sidebar name) | Path | Shown when (same rule the API enforces) |
|---|---|---|
| Email campaigns | `/dashboard/communications/campaigns` | `communication.campaign.manage` or `.approve` usable, and the MARKETING module on |
| Email templates | `/dashboard/communications/templates` | `communication.template.manage` usable (workspace admins) |
| Email senders | `/dashboard/communications/senders` | Email domains feature on, and `communication.sender.manage` or `communication.send` usable |
| Email domains | `/dashboard/communications/domains` | `communication.domain.manage` usable |
| Email reports | `/dashboard/communications/reports` | `communication.report.export` usable, or an email campaign right |
| Email setup | `/dashboard/communications/setup` | Workspace admin, once Email or Email domains is on |

- The facts come from `GET /api/communications/entitlements` (feature keys plus the person's Communications actions), fetched once per workspace per page load by `src/hooks/use-communications-access.ts` and shared by the sidebar and the section layout. Any error shows nothing, and the APIs still refuse.
- **"Usable"** means allowed, or refused only for a temporary sending reason (`COMMUNICATIONS_PAUSED`, `REPUTATION_*`, `DOMAIN_REPUTATION_*`). That keeps setup and reading reachable while sending is paused. A missing right or a switched-off feature hides the item.
- Partners never see the group.
- The sidebar names are unique, because the list is keyed by name (the Marketing "Campaigns" entry still exists).
- The group holding the current page now starts open on the first render too, not only after the effect.
- **Section layout** `src/app/dashboard/communications/layout.tsx` adds a "Communications" `<nav>` of links with `aria-current="page"`. Its last link is "Journeys (Marketing)", which points at `/dashboard/marketing?tab=journeys` (Q17).

**Moved pages and redirects** (`src/lib/legacy-routes.ts`; the old page files are removed, and the legacy-routes test forbids a redirect source that is still a page):

| Old address | New address |
|---|---|
| `/dashboard/settings/messaging/email-templates` (and `/:id`, which covers `/new?type=…`) | `/dashboard/communications/templates` (and `/:id`) |
| `/dashboard/settings/messaging/email-senders` | `/dashboard/communications/senders` |
| `/dashboard/settings/messaging/email-domains` | `/dashboard/communications/domains` |
| `/dashboard/settings/messaging/email-setup` | `/dashboard/communications/setup` |
| `/dashboard/communications` | `/dashboard/communications/campaigns` |

**Changes to the moved pages:**
- The page contents are unchanged except for their header comments.
- Templates and Domains gained a "no access" state on 403, because they are now outside Settings' admin-only layout.
- `TEMPLATES_PATH` (builder) and the Email setup checklist links (`setup-checklist.ts` HREF) point at the new addresses.

**Settings registry** (`src/lib/settings-pages.ts`, "Messaging & AI"):
- Email templates, Email setup, Email domains and Email senders stay listed, so Settings and global search still find them. They open the Communications pages, like Voice bots does, and their descriptions start "In Communications:".
- **New:** "Email campaign approvals" (`/dashboard/settings/messaging/email-approvals`, its own `Stamp` icon, gate COMMUNICATIONS_EMAIL_CAMPAIGNS).
- Email preferences (postal address; Do not Email is per lead), Email alerts, Email credits (read only) and Email routing stay where they were.
- The Email setup page now ends with an "Email settings" list linking all five, so the checklist, Communications and Settings lead to the same places.

## 2. Campaigns

**List** (`campaigns/page.tsx`):
- Name (link), status badge, schedule or next send, updated.
- "New campaign" appears only with the Manage right.
- Empty, error, permission and module states.
- A **Calendar** tab (WP-3E): an agenda, one list per day with headings. It shows workspace time, the schedule's own zone when it differs, the DST adjustment ("moved to the next valid minute" / "sends once, at the first"), the quiet-hours start and the run status, and flags truncation.

**Composer** (`campaigns/new`, `campaigns/[id]/edit`; `components/communications/campaigns/campaign-composer.tsx`):
- **Content:**
  - A template version picker, listing every saved email version with its version number, approval status and "not ready" when the template has send blockers. It links to the template.
  - Or a plain email body.
  - The subject.
- **Sender:** the senders the person may use for marketing (`/email-senders/available?category=MARKETING`), or "Routing rules / default sender" (null). Where to find the rules is a placeholder link to Settings › Email routing (WP-3J has no report yet; its rules UI was not touched).
- **Audience** (WP-3D, `audience-picker.tsx`):
  - lead list, saved view (leads or opportunities tab), lead filter, or opportunities filter, using the existing `FilterBuilder` and Smart View fields;
  - "Preview audience" calls `POST /audiences/preview` and shows the exact count under the person's record access, the eligibility breakdown (Do not Email shown as "Do not Email or opted out") and up to 5 **masked** examples;
  - fixed (snapshot) or live (dynamic) audience; a repeating campaign is always live.
- **Caps:** the recipient cap ("held for a new approval, never cut short") and the budget per send.
- **Schedule** (WP-3E, `schedule-editor.tsx`):
  - not scheduled, once, or repeating (daily, weekly on chosen days, or monthly on a day or the last day; every N; start; end never, on a date or after N sends);
  - a time zone picker (`TimeZoneSelect`);
  - late send (off: more than 30 minutes late is skipped; on: up to 1,440 minutes);
  - quiet hours (start and end, workspace zone).
  - A live preview shows the first send and the WP-3E warnings, using the same pure `validateSchedule` / `localDateTimeToInstant` the server uses.
- **Tracking:** on by default (Q7). The help text says opens are estimates and resends need tracking. **UTM** fields for the five `utm_*` keys; empty values are dropped.
- **A/B** (WP-3I, `ab-test-editor.tsx`):
  - versions B–E (subject, template, sender), test share 10–50 % or "everyone split";
  - compare by clicks, opens ("an estimate") or conversions ("attributed, not caused");
  - window 4–168 h;
  - who picks: the author, or "the highest rate … (a rule, not proof)", with the fixed "doesn't prove" sentence;
  - warnings when tracking is off or a repeating campaign isn't split 100 %.
- **Dry run and cost** (WP-3G, `estimate-panel.tsx`), on the saved draft (§4).
- **Submit, or submit for review** (a "Ask for a review before it can be sent" checkbox → `requestApproval`; no review by default, Q4). It saves first if the draft has changed. Editing an approved, scheduled or pending campaign warns that saving sends it back to draft.
- **Errors at the field:**
  - Every stable code (WP-3A `draftValidationErrors` and `referenceErrors`, WP-3E `validateSchedule`, WP-3I `abDraftErrors`, WP-3D freeze, WP-3F launch reasons) maps to a field id and plain words (`VALIDATION_TEXT`, `apiProblem`).
  - `INVALID_INPUT` maps its field path.
  - `FormField` links each error with `aria-describedby`, and an `ErrorSummary` takes focus.
  - Unknown codes are shown as "Not ready: CODE", never hidden.
  - `CAMPAIGN_VERSION_CONFLICT` shows a banner with Reload. WP-3E's note: the scheduler bumps `lockVersion`.

**Detail** (`campaigns/[id]/page.tsx`):
- **Header:** the status badge, "Edit" / "Edit and submit", and the actions the pure WP-3A state machine allows for the person's rights (`campaign-actions.ts`): Approve, Reject (**a reason is required**), Send now, Schedule, Resume, Pause, Withdraw, Reopen, Cancel. Each has a confirmation describing its effect.
  - A launch refusal (422 `VALIDATION_FAILED`) is shown with its reason in words.
  - A version conflict reloads quietly with a notice.
- **Overview:** a summary, the frozen audience (WP-3D definition and snapshot, no addresses), and the **status timeline**: created, versions frozen with fingerprint, submitted, approved with its basis, each send's start and outcome, and the current status with its reason.
- **Sends** (the run monitor, `run-monitor.tsx`), one card per run:
  - kind (send, recurring, A/B remainder, resend), status, start, release and finish times;
  - a progress bar (dispatched of eligible, `role="progressbar"`);
  - every recorded count: eligible, dispatched, accepted, unknown acceptance, failed, **Skipped: Do not Email (`skippedDoNotEmail`)**, suppressed or refused or cancelled, A/B holdout, credits used, released and held. Separate counts, never a funnel;
  - **held, skipped and waiting reasons in words** (`RUN_REASON_TEXT`: cap, owner, approval hash, reputation, warm-up and daily caps, credits and price, quiet hours, missed grace, and others);
  - the A/B assignment and the winner.
  - Pause, resume and cancel are the campaign actions above. A resend or an unfinished A/B remainder can be cancelled on its own (`runs/:runId/cancel`).
  - The monitor refreshes every 15 s while a send is active and the tab is visible.
- **Resend dialog** (`resend-dialog.tsx`, WP-3I/Q11):
  - basis: didn't open (estimates) or didn't click;
  - the server's **caveat**, the estimated recipients, the earliest time (24 h rule), budget left, earlier resends and blocking problems in words;
  - an optional send time;
  - a **required acknowledgement** checkbox ("some people who read the email will get it again") before "Schedule the resend" is enabled;
  - a 409's `earliestAt` is shown.
- **A/B test** (`ab-results.tsx`):
  - per test send, a table of delivered, metric count, rate and the difference from A in points;
  - the **server's caveats always listed**, with no significance wording (a test asserts this);
  - the window state.
  - **Winner choice:** a radiogroup of versions plus "Send nothing more". Choosing before the window ends needs an extra checkbox and sends `early: true`. There is an optional note.
- **Analytics** (WP-3L): summary, sends, versions (A/B only) and links datasets filtered to the campaign, each with an audited CSV link and the server's caveats. A sentence above them says conversions are **attributed, not caused** and **opens are estimates**.
- **Calendar:** this campaign's entries from the calendar API.

## 3. Approvals (WP-3H)

- **Policy settings UI** (Settings › Messaging & AI › Email campaign approvals; `components/communications/approvals/approval-policies.tsx`):
  - the rules list, with an on/off switch, conditions in words, levels in words, Edit and Remove (archive, with a confirmation);
  - the dialog: name, on/off, conditions (purposes, minimum recipients, minimum budget, repeating only), one or two levels (any approver, named roles or named people) and priority;
  - removed rules in a collapsed list;
  - "No rule is on: submitted campaigns are approved without review" when nothing is enabled (Q4);
  - API errors in words.
- **Inbox reject dialog** (`dashboard/approvals/page.tsx`): engine email campaign items now carry `reasonRequired: true` and `reviewHref` (the campaign page) from `listCampaignApprovalInbox`. The dialog marks the reason "required" and disables Reject until one is typed. Other items keep the optional reason. "Review" opens the campaign, not the Marketing list; only `/dashboard/…` hrefs are followed. Helpers: `src/lib/approval-inbox-ui.ts`.

## 4. WP-3G: dry run and cost estimate (new read-only API)

No WP-3G API existed (checked: no estimate, dry-run or cost route or service). Built:

- **`GET /api/communications/campaigns/[id]/estimate`** → `src/lib/server/communication-campaign-estimate.ts` → pure `src/lib/communication-campaigns/estimate.ts`.
- **Reads only:**
  - the campaign through WP-3A `getCampaign` (feature keys, a campaign right, MARKETING, this workspace);
  - eligibility through WP-3D `previewAudience` ("Email campaigns: Manage", its rate limit, field permissions);
  - the credit account, the price version in force (WP-I `findPriceVersion`) and the balance (WP-L `getAvailableCreditsNow`), in the person's workspace transaction.
- **Returns:**
  - the exact record count;
  - eligibility, exact when the preview's 200-record sample covers the audience, otherwise scaled and labelled an estimate;
  - recipients to send after the budget;
  - credits (1 per recipient, an upper bound);
  - the A/B split (test share per version, held);
  - **for workspace admins only:** the amount at the current price (rounded once, WP-I `chargeMinor`) and the balance number;
  - **for everyone:** whether the balance is enough;
  - problems: `NO_ELIGIBLE_RECIPIENTS`, `AUDIENCE_CAP_EXCEEDED` (held, never truncated), `BUDGET_BELOW_AUDIENCE`, `CREDIT_ACCOUNT_MISSING`, `PRICE_NOT_CONFIGURED`, `INSUFFICIENT_CREDITS`;
  - notes.
- **Writes nothing, reserves nothing, audits nothing,** proved natively (§7). `no-store`. Audience errors keep their WP-3D codes and campaign errors their WP-3A codes.

## 5. Small additions to finished server modules (listed as required)

| File | Change | Why |
|---|---|---|
| `src/lib/communication-campaigns/schemas.ts` (WP-3A) | `contentFields` accepts `recurrence` (WP-3E `recurrenceSchema`), `missedRunPolicy`, `quietHours` (not nullable: the column is NOT NULL) | The composer's schedule; this is WP-3E report §4.1 |
| `src/lib/server/communication-campaigns.ts` (WP-3A) | `contentColumns` maps the three fields (setting a recurrence clears `scheduledAt` and vice versa). `publicCampaign` returns them. `draftValidationErrors` uses WP-3E `validateSchedule` instead of `RECURRENCE_NOT_AVAILABLE` (a past one-time time is still `SCHEDULE_IN_PAST`). Submit passes the zone (a workspace lookup only for a rule without its own zone). `stateOf` uses the first occurrence after now for a recurring approved schedule (`scheduledInstantOf`), so schedule and resume store the right `nextOccurrenceAt` | WP-3E report §4.2 and §4.4. Recurring campaigns could not be submitted before |
| same file | `CampaignApprovalInboxItem` gains `reasonRequired: true` and `reviewHref` | The inbox reject fix |
| `src/lib/server/approval-inbox.ts` | `ApprovalInboxItem` gains optional `reasonRequired` and `reviewHref` | The same |
| `src/lib/communication-reports/setup-checklist.ts` (WP-M) | Domains and senders links point at Communications | The move |
| `src/components/communications/templates/builder/types.ts` (WP-3C) | `TEMPLATES_PATH` points at Communications › Templates | The move |

The composer always sends `scheduleTimezone`, so the frozen version carries the zone (WP-3E §4.3, done in the UI rather than at submit).

## 6. Accessibility

- Every control has a visible label (`FormField`, `<label htmlFor>`, `<legend>` for groups). Radio groups use `role="radiogroup"` with labels.
- Errors are linked with `aria-describedby` and `aria-invalid`, and the `ErrorSummary` takes focus.
- Previews, estimates and resend checks are in `aria-live="polite"` regions. Loading states use `role="status"` and failures `role="alert"`.
- Dialogs use the existing `StandardDialog` (Radix: focus trap, Escape, focus restore) and the shared confirm and reason dialogs.
- Tables have `scope="col"` headers and captions.
- The section navigation is a labelled `<nav>` with `aria-current`. Page tabs use the existing `PageTabs` (arrow keys) with a `role="tabpanel"` labelled by the active tab.
- The progress bar has `aria-valuenow`/`aria-valuemax` and a label.
- Colour comes only from the existing status tokens and badges, so no new colours. Text is never conveyed by colour alone (badges carry words).
- `motion-reduce` is respected on the progress bar.

## 7. Checks run

Node came from the given PATH. Logs are in the scratchpad, as `p3o-*.log`.

| Command | Result |
|---|---|
| `npx tsc --noEmit -p .` | Exit 2 with **one error, not WP-3O's**: `tests/communications-service/provisioning-adapter.test.ts(20,9)` lacks `restartDkimVerification`. That is another agent's change to the provisioning interface; the test is untracked and dated 13 Dec. **0 errors in WP-3O files or `src`.** I had first deleted the stale `.next/dev/types` (a generated cache from a `next dev` run at 15:52 that still listed the moved Settings pages); `next dev` regenerates it |
| eslint on every changed or new file | exit 0 (after escaping 7 apostrophes and quotes it flagged) |
| `npm run lint:crm` | exit 0 |
| `npm run env:check` | exit 0 (no new setting) |
| `tests/comm-p3o-navigation.test.ts` | 11/11 |
| `tests/comm-p3o-campaign-ui.test.ts` | 25/25 |
| `tests/comm-campaign-estimate.test.ts` | 10/10 |
| `tests/legacy-routes.test.ts` (every destination is a page, no source is a page, no chains, **each Settings page has its own icon**) | pass |
| `tests/log-redaction-guard.test.ts` | pass |
| `tests/comm-campaign-routes.test.ts` | 16/16, after limiting the submit's zone lookup to recurring rules without a zone (its in-memory database stand-in has no `TenantConfig`) |
| Full `npx vitest run` (one run, with WP-3O's changes) | **7,138 passed, 10 failed, 67 skipped**. 8 failures were `comm-campaign-routes` (fixed above, now 16/16). 2 are the known legacy `provider-secrets-at-rest` failures (`communications.ts`, not WP-3O) |
| `scripts/audit-module-gates.cjs` | all routes checked |
| `scripts/comm-campaign-estimate-smoke.ts` on a disposable PostgreSQL 16.14 | **PASS twice**, both RLS modes; generated DB/role count after cleanup 0:0 |
| `NODE_OPTIONS=--max-old-space-size=8192 npm run build` | **Compiled with warnings in 4.9 min** (the existing bullmq `@valkey/valkey-glide` warnings). Type check failed on two things: the stale `.next/dev/types` references, since cleared, and the other agent's test above. Not re-run after the cleanup (about 6 minutes, and it would still stop on that test); `tsc` above is the same check |
| Final focused run (19 files: the 3 new ones, legacy-routes, the redaction guard, campaign routes, state, version, schedule and scheduler, audience service, approvals inbox, approval routes and policy, the template builder, email setup, page titles, settings keywords, the module-gate audit) | **259/259** |

**What the native check proves:**
- The P3 chain (0186…0203, without the in-progress 0201 and 0202) is applied by the non-superuser owner after bootstrap and hardening, and the database stays **HARDENED**.
- **In each RLS mode** (scoped transactions asserted to use the app login, or the restricted NOBYPASSRLS login):
  - **Exact estimate:** a 150-lead list gives 122 eligible, with every reason equal to an independent count (NO_EMAIL 15, INVALID_ADDRESS 1, DUPLICATE_ADDRESS 8, Do not Email under OPTED_OUT 3, SUPPRESSED 1).
  - **Scaled estimate:** a 400-lead list is sampled at 200 and scaled to 400.
  - **Money and balance:** the budget limit (100), an amount of 350 (3,500 per 1,000 credits) for the admin only, and a balance of 1,000 included credits found sufficient. The A/B split is 80 (40 per version) with 320 held.
  - **No writes:** the row counts of versions, runs, recipients, audience definitions and snapshots, outbox, credit entries, reservations and buckets, recipients, suppressions and `AuditLog` are unchanged. No address appears in an estimate.
  - **Refusals:** an approver-only person gets `FORBIDDEN`; another workspace's manager gets `CAMPAIGN_NOT_FOUND`.
  - **Recurring schedule through the real WP-3A service:** a recurring weekly draft (late send 120 min, quiet hours 22:00–08:00) is created, submitted (APPROVED, validated by WP-3E) and scheduled, with `nextOccurrenceAt = 2027-01-04T04:30Z` (the first Monday 10:00 Kolkata). A malformed rule written to the row is refused at submit with `RECURRENCE_INVALID`.

**The disposable cluster:**
- `…/scratchpad/p3o-pg`, port 55801, `listen_addresses=127.0.0.1`, no Unix socket, SCRAM, a generated password in a scratch file;
- stopped and **deleted** afterwards;
- every URL is asserted to be loopback, the cluster's port and the generated database;
- the password does not appear in any log (checked);
- the dev database was never used.

## 8. Not done, limits and open points

- **Not run in a browser.** The checklist is below.
- **Templates for non-admins.** The template catalogue API is Tenant Admin only (WP-3B), so a campaign manager who isn't an admin sees "Only workspace admins can list templates". They can write a plain email or ask an admin. Suggested follow-up for the WP-3B owner: a read-only "approved email templates" list for the Manage right.
- **WP-3J routing rules UI:** not built (no WP-3J report yet). The composer and the Email setup page link to the existing Settings › Email routing page as the placeholder.
- **Not in this WP's list** (the reports mention them as optional UI):
  - a Super Admin stalled-runs list (WP-3F);
  - an execution-owner reassignment for runs held `OWNER_*` (no API exists);
  - a tenant panel for the workspace's own reputation state (WP-3K).
- **Run history** (`MarketingCampaignRunEvent`) has no read API, so the timeline is built from the campaign, its versions and its runs.
- **Estimate accuracy:**
  - On audiences over 200 records, eligibility is scaled from the first 200, and labelled.
  - The preview field-checks at most 4 templates (variant A first).
  - The amount is the value of the credits at the current price, not a bill: included credits are prepaid.
- **The recurring path** now passes submit and schedule. Its execution is WP-3E's and WP-3F's, which they report as unit-tested only (WP-3F: "WP-3A's submit still refuses recurrence"; that refusal is gone now). The coordinator should re-run the WP-3E and WP-3F native suites in the final gate.
- **The Marketing "Campaigns" entry** (legacy SMS/WhatsApp and Journeys) is unchanged. Engine email campaigns are not listed there; the Communications campaign list says where SMS, WhatsApp and Journeys are.
- **Records:** LEDGER and HANDOFF not updated, by instruction. Suggested notes:
  - D16 (Communications navigation): implemented and locally tested;
  - WP-3G: read-only estimate API built and natively tested.

## 9. Manual browser checklist for the owner

Use a workspace where a Super Admin has turned on Email, Bulk, Email campaigns and Email domains, with MARKETING on. Have three logins: a workspace admin, a user with only "Email campaigns: Manage", and a user with only "Email campaigns: Approve".

1. **Sidebar:**
   - As the admin, the sidebar shows a **Communications** group with Email campaigns, Email templates, Email senders, Email domains, Email reports and Email setup. The current page is highlighted.
   - As the Approve-only user, only Email campaigns and Email reports.
   - As a partner, or a user with neither right, no group.
   - Collapse the sidebar: the icons have tooltips.
2. **Old links:** open `/dashboard/settings/messaging/email-templates`, `…/email-senders`, `…/email-domains`, `…/email-setup` and `/dashboard/communications`. Each lands on its Communications page. Settings › Messaging & AI still lists them and they open the Communications pages. Global search for "email setup" finds it.
3. **Section tabs:** the "Communications" link row shows the current page. "Journeys (Marketing)" opens the Journeys tab.
4. **Templates:** open a template, edit it, go back to the list. Copy a starter. As a non-admin, "Only workspace admins can manage email templates".
5. **Composer:** New campaign. Check each part:
   - Tab through every field: each has a visible label and focus is visible.
   - Pick a template version, then a sender, or leave "Routing rules / default sender". The Email routing link opens.
   - Audience: a lead list → **Preview audience**: the count, the reasons and masked examples (no full address).
   - Try a saved view, and a lead filter with one condition.
   - Schedule:
     - "Once" at a time 2 minutes from now inside quiet hours: a warning appears.
     - "Repeating" weekly on Mon/Thu: the first send shows.
     - Pick a time zone different from the workspace's.
     - Turn on late send.
   - Tracking: turn it off with A/B on "Unique opens": a warning appears. Turn it back on.
   - A/B: add versions B and C, set 20 %, window 24 h, the rule option. Read the "not proof" text.
   - Save draft, then **Run a dry run**:
     - the counts, the credits, and (admin) the value and the balance;
     - as Manage-only, no money figures;
     - set a budget below the audience: the "doesn't cover everyone" problem.
   - Clear the subject and **Submit**: the error summary takes focus and the link jumps to Subject.
   - Fix it and submit: the toast says approved, and you land on the campaign.
6. **Approval rules:**
   - In Settings › Messaging & AI › Email campaign approvals, add a rule (marketing, 1+ recipients, level 1 any approver, level 2 a role). Turn it on.
   - Submit a campaign as Manage-only: it waits for approval.
   - As the author, the campaign page shows no Approve.
   - As the Approve-only user: My work › Approvals lists it; **Reject is disabled until a reason is typed**; "Review" opens the campaign page. Approve level 1, then approve level 2 as another approver.
   - Remove the rule.
7. **Campaign page:**
   - Overview: the summary, the frozen audience and the timeline (created, version frozen, submitted, approved with basis).
   - **Send now** (local SES stand-in only): the confirmation, then a refusal in words if credits or price aren't set (for example "No email price is set yet").
   - With a price and credits: the Sends tab shows the run card, the progress bar, the counts incl. "Skipped: Do not Email" (mark a lead Do not Email first), and refreshes every 15 s.
   - **Pause**, check the run says Paused, **Resume**, **Cancel** (with a reason).
8. **Resend:** on a completed send, "Resend to people who didn't open…": the caveat, the earliest time and the estimated recipients. **Schedule the resend** stays disabled until the acknowledgement is ticked. Cancel the resend from its card.
9. **A/B:**
   - After the test send completes, the A/B tab shows the table, every caveat and "Window open".
   - Choosing a version needs the "choose now, before the window ends" tick.
   - "Send nothing more" also works.
10. **Analytics and reports:**
    - The campaign Analytics tab shows the summary, sends, versions and links with N/A where not measured, the caveats ("Attributed, not caused", "Opens are estimates") and CSV downloads.
    - Email reports lists the workspace email reports, which open in the Reports library, and shows the campaign analytics with a date range. "Credits and cost" appears for admins only.
11. **Calendar:** Email campaigns › Calendar lists the scheduled sends by day, with times in the workspace zone and the other zone when different.
12. **Email setup:** the checklist links (Domains, Senders) open the Communications pages. The "Email settings" list opens Email preferences (postal address), Email alerts, Email credits, Email campaign approvals and Email routing.
13. **Keyboard and screen reader:**
    - The dialogs (reject reason, resend, approval rule) trap focus, close on Escape and return focus to the button.
    - Arrow keys move between page tabs.
    - The previews and estimates are announced (live regions).
14. **Narrow screen (375 px):** the composer, the run cards and the tables reflow or scroll inside their box; the sticky Submit bar stays reachable.

## 10. Files

**New:**
- Navigation: `src/lib/communications-navigation.ts`, `src/hooks/use-communications-access.ts`, `src/components/communications/section/communications-nav.tsx`, `src/app/dashboard/communications/layout.tsx`
- Campaign pages: `src/app/dashboard/communications/campaigns/page.tsx`, `campaigns/new/page.tsx`, `campaigns/[id]/page.tsx`, `campaigns/[id]/edit/page.tsx`
- Reports page: `src/app/dashboard/communications/reports/page.tsx`
- Moved pages: `src/app/dashboard/communications/templates/page.tsx`, `templates/new/page.tsx`, `templates/[id]/page.tsx`, `senders/page.tsx`, `domains/page.tsx`, `setup/page.tsx`
- Campaign components: `src/components/communications/campaigns/types.ts`, `campaign-list.tsx`, `campaign-composer.tsx`, `audience-picker.tsx`, `schedule-editor.tsx`, `ab-test-editor.tsx`, `estimate-panel.tsx`, `campaign-actions.ts`, `run-monitor.tsx`, `ab-results.tsx`, `resend-dialog.tsx`, `analytics-dataset.tsx`
- Approvals: `src/components/communications/approvals/approval-policies.tsx`, `src/app/dashboard/settings/messaging/email-approvals/page.tsx`, `src/lib/approval-inbox-ui.ts`
- WP-3G: `src/lib/communication-campaigns/estimate.ts`, `src/lib/server/communication-campaign-estimate.ts`, `src/app/api/communications/campaigns/[id]/estimate/route.ts`
- Tests: `tests/comm-p3o-navigation.test.ts`, `tests/comm-p3o-campaign-ui.test.ts`, `tests/comm-campaign-estimate.test.ts`
- Native check: `scripts/comm-campaign-estimate-smoke.ts`
- `docs/communications-p3/reports/WP-3O-REPORT.md` (this report)

**Changed:**
- `src/components/layout/NavigationDrawer.tsx` (an additive group and items; the active group starts open)
- `src/lib/settings-pages.ts`, `src/lib/legacy-routes.ts`
- `src/app/dashboard/approvals/page.tsx`
- `src/lib/communication-campaigns/schemas.ts`, `src/lib/server/communication-campaigns.ts`, `src/lib/server/approval-inbox.ts`
- `src/lib/communication-reports/setup-checklist.ts`, `src/components/communications/templates/builder/types.ts`
- `tests/communication-template-builder.test.ts`, `tests/comm-email-setup.test.ts` (new addresses)

**Removed (moved):** `src/app/dashboard/settings/messaging/email-templates/**`, `email-senders/page.tsx`, `email-domains/page.tsx`, `email-setup/page.tsx`.

## Follow-up: read-only template list

Fixes "Templates for non-admins" (§8). Local only; no migration, no git.

**API** (`src/lib/server/communication-template-catalogue.ts`, new routes under `src/app/api/communications/templates/approved/`):
- `GET /api/communications/templates/approved`: every **APPROVED** version of the workspace's **active EMAIL** templates, newest version first per template (cap 500). Each item: id, name, locale, version, purpose, editor type, subject, description, approvedAt, variables (each with `masked: true` when the viewer can't read its field), content hash, send blockers.
- `GET /api/communications/templates/approved/:id[?sampleLeadId=…&loadImages=true]`: the same item plus the existing sandboxed preview (`previewStoredVersion`, shared with the admin preview). Fields the viewer can't read show as •••; an optional sample lead goes through the scoped, masked `getLeadForTenant`. Same 60/min preview rate limit.
- **Never returned:** drafts, pending, rejected or archived versions (404 by id), other channels, design JSON, stored or authored HTML, `editable`, `usedAt`, `createdBy`. A draft's content hash (its edit token) can't leave this path.
- **Access** (`requireApprovedReader`): the campaign Manage right (`campaignRightsFor`, from the role or a permission template), or a template right. All three template rights map to workspace admin today, so that half is the same check as the admin-only catalogue. Approve-only users, plain users and partners get 403 `TEMPLATE_READ_FORBIDDEN`, before any SQL.
- **Scope:** the workspace comes from the session. Statements run in the tenant transaction and name the workspace, so another workspace's id is 404. The query string is strict (an unknown key is 400).
- **Writes** stay on `requireManager` / `requireTenantAdmin`, which is `communication.template.manage`.

**Composer** (`campaign-composer.tsx`, new `approved-template-preview.tsx`):
- The picker (and the A/B variant pickers, which use the same options) now reads `/templates/approved`.
- A version the campaign already uses that isn't approved or listed stays selectable, as "Current choice (not an approved version)", with help text.
- "Preview this version" shows the sandboxed preview (`EmailPreview`). The link reads "Open in Templates (admins)".
- **Behaviour change for admins:** the picker no longer lists DRAFT or pending versions. In a workspace without "require template approval", an admin can approve their own version (self-approval is blocked only when approval is required), and it then appears.

**Checks:**
- `tests/communication-template-approved.test.ts` (new, 7 tests):
  - a non-admin with Manage sees approved versions only;
  - without the right: 403;
  - drafts are hidden (404 by id);
  - another workspace: 404;
  - masked variables and preview;
  - writes stay admin-only;
  - the picker options and the preview path.
- Template and campaign suites plus `tests/log-redaction-guard.test.ts`: 13 files, 186/186. Admin-only routes, no-bare-fetch, module-gate and tenant-isolation suites: 98/98.
- eslint on changed files and `npm run lint:crm`: clean.
- `tsc --noEmit`: clean for these files. The only errors (5) are in `tests/comm-p2p3-review-fixes.test.ts`, which another agent is editing; they are not from this change.
- No native PG run: the two queries are plain selects of existing columns, with the existing tenant filter.

**Files:**
- `src/lib/server/communication-template-catalogue.ts`
- `src/lib/communication-templates/content.ts` (`approvedReadQuerySchema`)
- `src/app/api/communications/templates/approved/route.ts`, `…/approved/[id]/route.ts` (new)
- `src/components/communications/templates/builder/types.ts`
- `src/components/communications/campaigns/campaign-composer.tsx`, `approved-template-preview.tsx` (new)
- `tests/communication-template-approved.test.ts` (new)
