# Piece 3: Batch A and B implementation report (2026-12-16)

Scope: the owner-approved Batch A (quick wins) and Batch B (consistency) findings of `PIECE-3-UI-AUDIT.md`, limited to Communications (except templates and the composer), Settings › Messaging & AI, Platform admin › Communications, and copy/consistency in `settings/integrations/section-messaging.tsx`. No git, no npm install, nothing run against production, AWS or the dev database. No API or server behaviour changed: the only `src/lib` edits are browser-safe copy (`setup-checklist.ts` summaries, `communication-domains/records.ts` texts) and the new helper.

## Shared code for other agents

- **`src/lib/communication-copy/codes.ts`**: the code-to-text helper (pure, browser-safe).
  - `codeText(code, { audience: "tenant" | "platform" })`: one plain-language phrase for any Communications code. Covers setup checklist `missing` (`FEATURE_OFF_*`, `TRIAL_EXPIRED_*`, `DNS_PENDING:<state>`, `DOMAIN_<state>[:<error>]`, `CONFIGURATION_SET_<TX|MKT>_<state>`, `<CATEGORY>:<sender refusal>`, …), routing readiness blockers, template send blockers (`TEMPLATE_NOT_APPROVED`, `TEMPLATE_HTML_NOT_RENDERED`, …), domain drift codes, sender refusals and provider error codes (`SES_ACCESS_DENIED`, …). Codes it doesn't know are still turned into words. For tenants, "SES" and "Amazon" never appear (it says "our email service"). The platform wording keeps "SES" where staff need the cause.
  - `codesText(codes, opts)`: a list in words, de-duplicated, order kept.
  - `codeWithDetail(code)`: `{ text, code }` for Super Admin pages that keep the code as a tooltip.
  - `emailRouteLabel(route, audience)`: `SMTP`, `LEGACY`, `SES_CANARY`, `SES`, `BLOCKED` in words.
  - `outboxStatusLabel(status)`: `QUEUED`, `FAILED`, `UNKNOWN_ACCEPTANCE` … in words.
  - The template builder agent can use `codesText(sendBlockers)` for TB-04 and CA-01-style messages. TB-03 (validation issue codes) still needs its own map in the builder.
- `src/components/communications/shared/option-select.tsx`: `OptionSelect`, the shared `ui/select` with an options array. An `emptyLabel` choice maps to `""` (Radix can't hold an empty value). `id` and `aria-*` go on the trigger, so `FormField` and `<Label htmlFor>` still work.
- `src/components/communications/shared/row-actions-menu.tsx`: `RowActionsMenu`, a labelled "more actions" dropdown. Destructive items come last and are styled destructive.
- `src/components/communications/shared/form-skeleton.tsx`: `FormSkeleton`, the one loading style for forms and detail panels (`role="status"`, sr-only "Loading"). Lists use the existing `TableSkeleton`.

## Findings implemented (by audit id)

### Batch A
- **Stale copy:**
  - DO-01: a verified domain now says "Verified. Next: add a sender on this domain", with an **Add a sender** button. The `VERIFIED` help in `records.ts` was changed too. The Domains header is now "Verify the domain your emails come from."
  - SE-01: Reply-To help is now "We email a confirmation link to that mailbox; it expires in 72 hours…".
  - PA-01: the platform Email domains description no longer says sending is unavailable; it points to the Email routing page.
  - MC-01: the price row now says "Not set: ask Unnatify to set your email price before sending".
- **Codes to words** (via the helper):
  - SU-01: tenants no longer see the "Missing:" codes. Super Admins see a small "Codes (Super Admin)" line.
  - SU-02: "Unnatify will switch your email on once these are done: <checklist item labels>".
  - CA-01: composer send blockers.
  - CA-03: source, snapshot status and "Fields used" on the campaign page, and "Fields used" in the audience preview. This one uses `audienceFieldLabel`, e.g. "Lead email".
  - DO-03: drift codes are listed as sentences.
  - PA-02: "Switch to <route label>", filter options in words, route and status cells in words with the code as a tooltip.
  - PA-03: DKIM and MAIL FROM statuses and problems are in words, with the code in `title`.
  - IN-04: channel and provider-type labels, and outbox statuses as `StatusBadge`.
- **No vendor names on tenant pages:**
  - DO-02: domain detail steps and notes, check toast, removal dialog, record status "Confirmed" (was "Confirmed by SES"), state help texts, DNS hint, SPF record purpose. The sender blocked reason `SES_TENANT_PAUSED` too.
  - SU-03: the four setup-checklist summaries.
- CA-04: Reject and Cancel campaign use the `destructive` variant.
- SU-04: each fix button says what it does ("Add a domain", "Add a sender", "Manage Reply-To", "Add postal address", "View credits").
- **Overflow and accessibility:**
  - MP-03: `break-all` on suppressed addresses.
  - IN-05: the "Connector enabled" label is tied to its switch.
  - AI-02: unique ids; the modules are a `fieldset` with a legend.
  - AI-05: labels on the prompt-template inputs.
  - Also: `aria-label` on the AI enable switch and on the template switches, and wrapping on recipient lines.
- **Sentence case and punctuation:**
  - AI-04: tabs are "Provider and guardrails", "Prompt templates" and "Usage and cost". Also "Turn on the AI assistant", "—" instead of "--", and "Saving…".
  - IN-03: all Title Case labels in `section-messaging.tsx`. "EMAIL Provider" is now "Email provider" (channel labels from `CHANNELS`).
- **Plain-text references now links:**
  - SE-02: Senders links to Email domains.
  - SE-03: the Defaults text now says routing rules come first, and links to Email routing.
  - MR-03: Email routing links to Email senders, both on the page and in `rule-form.tsx`.
  - MF-03: a Settings › Modules button on the frequency-limits module error.
- **AI-01 (bug):** a failed load returned an `ErrorState` from inside `saveSettings`, so the page stayed on "Loading…" for ever. A gate is now checked before render (`aiSettingsGate` in `ai-assistant/load-state.tsx`): a load error shows an error state with "Try again", and loading shows a skeleton. The header is visible in both.
- **AI-03:** the modules are keyboard-operable `Checkbox`es labelled "Leads", "Opportunities" and "Reports". Usage "By module" rows use the same names, and request statuses use `StatusBadge`.
- **Dates:**
  - CA-09: calendar days read as "Sun, 14 Mar", and other-zone times as "Sun, 14 Mar, 03:00".
  - MP-04: `formatWorkspaceDate` for suppressions.
  - MR-04: `formatWorkspaceDateTime` and `StatusBadge` in the rule history.
  - RE-01: the default report range is computed in the workspace time zone.
- **Other quick wins in scope** (tagged [QW] in the audit, not part of any batch):
  - CA-02: the campaign page shows the sender as `name <address>`, looked up from the same available-senders list the composer uses.
  - CA-05: "View template"; "Automatic (routing rules, then the default sender)".
  - CA-06: shorter budget help.
  - CA-07: UTM labels like "Source (utm_source)".
  - CA-08: no content fingerprint in the timeline.
  - DO-05: a skeleton while another domain loads, and an inline error with retry if it fails.
  - MR-05: "Version N".
  - RE-02: the metric version is hidden in the email report header.
  - PA-05: "Ask engineering to run …".

### Batch B
- **X-01, CA-11, SE-06, MR-06, RE-03, PA-06:** every native `<select>`, checkbox and radio in scope now uses `OptionSelect`, `Checkbox` or `RadioGroup`:
  - campaigns: composer, audience picker, schedule editor, A/B editor, A/B results, resend dialog
  - approval policies, reports page
  - senders: page, shared sender form
  - routing: page (6 selects), rule form, platform routing console
  - credits: platform credit workspace, platform credits page (workspace and currency)

  `SELECT_CLASS` is removed. PA-06's currency is now a Select (INR, USD, EUR, GBP, AED, SGD, AUD).
- **X-02 and X-03** (TB-14 is out of scope):
  - Plain "Loading…"/"Loading..." text and page-level spinners are replaced by `FormSkeleton` or `TableSkeleton`, with the header kept visible: CA-10, SE-05, MR-08, IN-13, the setup page, approvals, AI usage and the events panel. On the platform side: gates, health, reputation, routing, platform email, email domains and credits.
  - MP-05: the standard `min-w-0 space-y-4` page wrapper, also on frequency limits and snippets. The `max-w-*` caps are removed, so sibling Settings pages have the same width.
  - MC-02: an `EmptyState` when credits aren't set up; "On hold for emails being sent".
  - IN-13: inline `ErrorState` in the messaging tab.
  - PA-04: `ErrorState kind="permission"` on all seven platform pages.
- **SE-07 and MR-07:** row action menus. Senders keep Edit visible, with Turn off/on and Archive in the menu. Routing keeps the arrows and Edit, with Turn off, History and Archive in the menu.
- **Status badges:** `StatusBadge` in MR-04, email preferences, approval policies, the AI page, section-messaging and the communication events panel (delivery tones).
- **MA-01:** split layout; the alert level is locked while the low-credit warning is off.
- **MP-02:** the "Consent policy version" field is no longer shown. Its stored value is still sent back unchanged.
- **SE-04:** the last ticked personal-sender kind is disabled, with "Choose at least one kind."

## Findings skipped and why
- **Out of scope** (template builder and template pages, other agents): TB-01–TB-16, TB-29, TL-02, TL-03. TB-04 can now use `codesText`.
- **Out of scope** (Integrations files other than `section-messaging.tsx`): IN-06, IN-07, IN-08, IN-10 (`section-webhooks.tsx`, `section-lead-capture.tsx`), IN-11 (`section-health.tsx`), and IN-12 (`section-webhooks.tsx`, `phone-system/recent-calls.tsx`, Integrations `page.tsx` dialog titles). They need those files.
- **IN-04 "See all" link to the email reports:** not added. The tab's outbox is the legacy connector queue, not the Unnatify email reports, so the link would mislead. Needs a product call.
- **MF-01 copy-only option:** grouped with MF-02 in Batch D, which needs an engineer's check first. Left as is.

## Batch D items left untouched
SU-05 and X-04 (readiness banner, next-step links across pages, "part of Email setup" header links), CA-12 (Submit and schedule), CA-13 (subject from the template), CA-14 (auto-save before the dry run), CA-15 (progress rail), CA-16 (empty-filter warning), CA-17 (campaign email preview), CA-18 (hide Approve for the author), CA-19 and RE-04 (KPI tiles and trend), CA-20 (campaign list toolbar), DO-04 (domain list first), MR-01 and MR-02 (inline routing test result, record picker), MP-01 (save each section separately), MF-01 and MF-02, IN-01 (structured SMTP form), IN-02 (template approval move and callout), PA-07 and PA-08 (workspace search, onboarding panel, platform cross-reference links), X-06 (settings hub regrouping).

## Files changed
New:
- `src/lib/communication-copy/codes.ts`
- `src/components/communications/shared/option-select.tsx`
- `src/components/communications/shared/row-actions-menu.tsx`
- `src/components/communications/shared/form-skeleton.tsx`
- `src/app/dashboard/settings/messaging/ai-assistant/load-state.tsx`
- `tests/communication-copy-codes.test.ts`
- `tests/ai-assistant-settings-ui.test.ts`
- `tests/comm-ui-audit-batch-ab.test.ts`

Modified:
- **lib (copy only):** `src/lib/communication-reports/setup-checklist.ts`, `src/lib/communication-domains/records.ts`
- **Communications pages:** `src/app/dashboard/communications/{setup,domains,senders,reports}/page.tsx`, `campaigns/[id]/page.tsx`, `campaigns/[id]/edit/page.tsx`
- **Communications components:**
  - `setup/email-setup-checklist.tsx`
  - `domains/{domain-detail,platform-domain-list}.tsx`
  - `senders/{category-checkboxes,shared-sender-form,types}`
  - `campaigns/{campaign-composer,audience-picker,schedule-editor,ab-test-editor,ab-results,resend-dialog,campaign-list,campaign-actions}`
  - `approvals/approval-policies.tsx`
  - `reports/email-report-panel.tsx`
  - `gates/platform-gates-console.tsx`, `platform-email-console.tsx`, `health/platform-health-console.tsx`, `reputation/platform-reputation-console.tsx`
  - `routing/{platform-email-routing-console,rule-form}.tsx`
  - `credits/platform-credit-workspace.tsx`
  - `communication-events-panel.tsx`
- **Settings › Messaging:** `src/app/dashboard/settings/messaging/{ai-assistant,email-alerts,email-credits,email-preferences,email-routing,frequency-limits,snippets}/page.tsx`
- **Integrations:** `src/app/dashboard/settings/integrations/section-messaging.tsx`
- **Platform admin:** `src/app/platform-admin/communications/{controls,credits,email-domains,email-routing,health,platform-email,reputation}/page.tsx`
- **Tests updated for the new copy:** `tests/comm-email-setup.test.ts`, `tests/comm-domain-ui.test.ts`, `tests/comm-p3o-campaign-ui.test.ts`

## Tests run (Node 24.24.0)
- **Baseline before any change:** the 33 test files touching the area passed, 659 of 659.
- **`npx tsc --noEmit -p tsconfig.json`:** no errors in my files. It reports errors only in files other agents are editing right now: `src/components/communications/templates/builder/{block-properties,rich-text-editor,template-builder}.tsx` (`insertMenu`) and `src/lib/server/manual-email.ts` (`composed`).
- **`npx eslint <all changed files>`:** clean.
- **After the changes:** the same 33 files plus the 3 new ones pass. That includes `comm-p3o-campaign-ui` (25), `communication-copy-codes` (18), `ai-assistant-settings-ui` (5) and `comm-ui-audit-batch-ab` (11).
- **`npm run -s lint:crm` and the full `npx vitest run`:** results are in the "Final checks" section below.
- No DB-backed test was needed. The suite is mocked, so no PG cluster was started.

## Notes for review
- Radix Select and RadioGroup keep a hidden, `aria-hidden` native control for forms. The composer test checks that no *visible* native control is left.
- `OptionSelect` disables the lead-list and saved-view pickers when the list is empty. Before, they showed a selectable "No lists yet" option.
- The communication events panel is in scope (`src/components/communications/`) but is shown on the lead and opportunity pages. Only its badges, loading state and heading changed.

## Final checks (run after the report was drafted)
- `npm run -s lint:crm`: exit 0, no findings.
- Full `npx vitest run`: 576 test files passed, 8 skipped. 7,504 tests passed, 69 skipped. Exit 0.

## Integrations follow-up (2026-12-16)

The Settings › Integrations findings skipped above, done now that the External push and import agents have finished. Copy, CSS, accessibility and display only: no API, server or data change. `section-external-push.tsx` and `section-imports.tsx` were not touched.

### Findings done
- **IN-06:** the webhook URL wraps (`min-w-0 break-all`).
- **IN-07:** the delete icon button has `aria-label="Delete <webhook name>"`. The icons are `aria-hidden`.
- **IN-08:** each webhook shows an "Active" or "Paused" `StatusBadge` next to its name. The icon stays, as decoration.
- **IN-10:** raw codes are now words:
  - Webhook events read "Lead created", "Case SLA warning" and so on, through `webhookEventLabel` (in `integrations-shared.tsx`, built on `humanizeEnum`). This covers the row badges, the sample-payload event picker, the Add webhook checkboxes and the Deliveries table. The code stays as a `title` tooltip because receivers see it as `eventType`.
  - Lead-capture statuses are a `StatusBadge`: Accepted, Duplicate, Rejected, Failed.
  - Webhook delivery statuses use `StatusBadge kind="delivery"`.
  - `INBOUND_EVENT_STATUS_CLASSNAMES` and `WEBHOOK_DELIVERY_STATUS_CLASSNAMES` were replaced by the label/tone helpers. Nothing else used them.
- **IN-11:** Connection health changes:
  - The heading is now "Connection health", matching the tab.
  - Statuses are a `StatusBadge`: Working, Needs attention, Not working, Not set up.
  - A connector that isn't working gets a "Set up in …" link to the tab that configures it: email/SMS/WhatsApp → `?section=messaging`, telephony → `?section=phone-system`, outbound webhooks → `?section=webhooks`. The link only shows when that tab is visible (module on). Database, Redis, queues, ML and storage get no link, because Unnatify runs them.
  - Also: the warning icon uses the status token, "4 ms" spacing, and the empty spinner has `role="status"`.
- **IN-12:** sentence case and "—" for:
  - "Webhook subscriptions", "Add webhook", "Recent call logs"
  - the dialog titles "Add webhook subscription" and "Deliveries — <name>"
  - the dialog labels "Webhook name", "Secret (optional)", "Rate limit (deliveries per minute)" and "Create webhook"
  - the Import CSV dialog in `page.tsx`: "Run import", "CSV column", "CRM field", "Sample value", and "…" instead of "...". These are copy only; the imports section is untouched.
  - The phone-system notes that name the card were updated to "Recent call logs" (`test-tab.tsx`, `custom-request-editor.tsx`, `call-log-notes.ts` comment).
- **Same files, same pattern** (IN-13 for health, extended to lead capture):
  - Loading uses `FormSkeleton` and errors use `ErrorState variant="inline"` with "Try again" in the Connection health and Lead capture tabs.
  - Lead capture now uses sentence case ("Lead capture webhook", "Test payload console", "Recent events", "Send test payload", "— lead ID …") and the test payload box has an `aria-label`.
  - The Deliveries dialog loads with a `TableSkeleton`, and the Add webhook "Events" checkboxes are a labelled group.
  - Unused imports were removed from `page.tsx`.

### Skipped
- **TB-04 via `codesText`:** skipped. The template builder agent already did TB-04 with its own map (`builder/issue-copy.ts`: `blockerText`, `blockerSummary`, `APPROVAL_STATUS`), which is shorter builder wording ("Archived", "Rejected"). It also hides blockers the approval badge already shows. Switching to `codesText` would change the builder's copy and its tests, so it isn't trivial.
- **IN-09** (phone-format control placement, repeated `PhoneTokenHelp`): not in this request. It moves a control, so it is a layout change.
- `RowActionsMenu` and `OptionSelect` weren't needed: the webhook row keeps its visible buttons (only labelled), and these tabs have no native selects.
- The page-level "Unable to load integrations" box in `page.tsx` was left as is. No finding covers it.

### Files
- New: `tests/integrations-ui-audit.test.ts` (14 tests).
- Modified, in `src/app/dashboard/settings/integrations/`:
  - `integrations-shared.tsx`: `webhookEventLabel`, `inboundEventStatus`, `connectorHealthStatus` and `connectorFixSection`, replacing the two class-name maps
  - `section-webhooks.tsx`, `section-lead-capture.tsx`, `section-health.tsx` (also exports `connectorFixLink`), `page.tsx`
  - `phone-system/recent-calls.tsx`, `phone-system/test-tab.tsx`, `phone-system/custom-request-editor.tsx`, `phone-system/call-log-notes.ts` (comment)
- Test updated for the new copy: `tests/phone-system-review-minors.test.ts` (TR-M6: "Recent call logs").

### Checks (Node 24)
- `npx tsc --noEmit -p tsconfig.json`: no errors anywhere.
- `npx eslint` on all changed files: clean.
- `npm run -s lint:crm`: exit 0.
- Integrations, telephony UI, display-map and Batch A+B tests: 20 files, 300 tests passed.
- Full `npx vitest run`: 577 files passed, 8 skipped. 7,518 tests passed, 69 skipped.
- Nothing was run against a database, AWS or production.
