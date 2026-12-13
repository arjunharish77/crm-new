# T12 report: Phone system settings shell

Status: DONE

## Files changed (under /Users/arjunh/Documents/crm/crm)
Modified:
- src/app/dashboard/settings/integrations/section-phone-system.tsx (shell: provider card, SettingsSections "Phone system section" with urlKey phoneTab, save bar, Recent Call Logs unchanged)
- src/app/dashboard/settings/integrations/use-integrations-settings.tsx (typed TelephonyDraft state, savedTelephony, savingTelephony, telephonyProblems, workspaceUsers(+Error) from GET /users, handleSaveTelephony sends draftToPayload, handleRotateCallUpdateUrl; telephonySection state removed; webhook-secret rotate kept)
- scripts/ui-integrations-settings-smoke.cjs (selectors moved from the old "Telephony section" select to the provider radios and the "Phone system section" selector; not runnable here, no browser). The scripts/ui-module-health-smoke.cjs change in git status is not mine.
Created (src/app/dashboard/settings/integrations/phone-system/):
- telephony-draft.ts, tab-props.ts, provider-card.tsx, agent-mapping-table.tsx
- numbers-agents-tab.tsx, compliance-queues-tab.tsx (filled)
- call-updates-tab.tsx, agent-panel-popup-tab.tsx, teams-tab.tsx, test-tab.tsx (placeholders)
Tests created: tests/telephony-draft.test.ts, tests/phone-system-ui.test.ts

## Slots for later tasks (each edits only its own file)
- Props contract for every tab (phone-system/tab-props.ts): `PhoneSystemTabProps = { draft: TelephonyDraft; onChange(patch); providerKind; savedDraft; hasUnsavedChanges; tenantId; settings: IntegrationsSettings }`. Anything else (users, teams, DND list, copyToClipboard, handlers like handleRotateCallUpdateUrl / handleRotateTelephonySecret, callLogs) is read from `settings`.
- Shell maps tab id to component in TAB_COMPONENTS; later tasks do not edit section-phone-system.tsx.
- T13: call-updates-tab.tsx (CallUpdatesTab); custom request editor goes in provider-card.tsx `CustomRequestSlot` (the `customSlot` prop). Draft already holds every field it needs, plus callUpdateUrl, hasConnectorApiKey, webhookSecret; handleRotateCallUpdateUrl exists. The old signed-secret UI was removed from the screen; T13 re-homes it (handler stays in the hook).
- T14: agent-panel-popup-tab.tsx, teams-tab.tsx. Draft helpers `panelPermissionFlags` / `panelPermissionsFromFlags`. The read-only "Agent popup API" URL copy field is NOT shown right now; T14 adds it.
- T15: test-tab.tsx; `savedDraft` and `hasUnsavedChanges` support "Save your changes first". testCall state and handleTestClickToCall were left in the hook for T15 to drop; the old Click-to-call test accordion is gone from the screen.
- Draft fields needed by T13-T15 are in telephony-draft.ts; the later tasks should not need to edit it.

## Tests
- tests/telephony-draft.test.ts, tests/phone-system-ui.test.ts: 23 tests pass, including Plivo and custom drafts passing through the real saveTelephonySettingsForTenant validation (db/guard mocked) and reading back.
- tsc clean; eslint clean on changed files; npm run lint:crm clean.
- Full npx vitest run: 353 files, 4229 tests pass (an earlier run had 2 failures in a buildAppScopedActor test I did not touch, from a parallel task; passes on re-run).
- Smokes: plivo 17 passed; contextual-prefill 13 passed. demo-seed-smoke not run. No migrations.

## UI description (from code; no browser)
1440px: a Provider card (title, Enabled switch with visible label, two side-by-side radio option cards Plivo / Custom (HTTP) connector with the chosen one highlighted). Plivo shows Auth ID, token, ring time, unavailable message, recording switch, Test connection and Application URLs; custom shows Name plus a dashed slot for the request editor. Below: real arrow-key tabs (Numbers & agents, [Call updates custom only], Agent panel & popup, Teams, Compliance & queues, Test), tab content, a footer bar with "Save phone system" (aria-busy while saving, errors listed in the bar and in a toast), then Recent Call Logs. With no provider: "Choose a provider to set up calling" and no tabs. Numbers tab: three number fields in two columns, custom-only phone-format selects, and the agent table (User select, Agent phone, Agent id/extension for custom, Remove) with "Add agent" and the +91 hint; users in other rows are disabled in the options.
390px: option cards stack; tabs become a labelled "Phone system section" select; fields are single column; each agent row becomes a bordered card with captioned fields and a Remove button; no horizontal page scroll.
Light/dark use existing tokens only.

## Deviations
- The user select's accessible name comes from SelectField's label ("User, row N") rather than an aria-label attribute, since SelectField doesn't pass aria-label through (shared file untouched).
- The agent table is one DOM structure restyled by breakpoint (table at md+, cards below), so controls are not duplicated.
- Added validateTelephonyDraft (client checks for Plivo basics, user missing on a row, duplicate users) and isDraftDirty.
- Draft default click-to-call template now uses {{token}} names.

Commits created: none (owner commits at the end)
