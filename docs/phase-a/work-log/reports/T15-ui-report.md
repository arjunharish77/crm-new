# T15 UI report: Test tab

Status: DONE (one note below on the hook cleanup)

## Files (under /Users/arjunh/Documents/crm/crm)
Modified: src/app/dashboard/settings/integrations/phone-system/test-tab.tsx (placeholder replaced; root keeps data-slot="phone-tab-test")
Created: src/app/dashboard/settings/integrations/phone-system/test-tab-helpers.ts (pure), tests/phone-system-test-tab.test.ts (13 tests)

## Behaviour
- Preview: phone + optional lead id, button "Preview" posts the UNSAVED draft (draftToPayload) to /test/preview. Shows server warnings (alert), the masked request (method, URL, headers, body pretty-printed, Copy button, unresolved merge fields), the Plivo from/agent/customer list for Plivo, and the "Outcome push" block when returned.
- Place a test call: phone + optional lead id. Disabled with a visible reason ("Save your changes first...") while hasUnsavedChanges or phone empty. Click opens the app's confirm dialog (useConfirmDialog, rendered locally so no provider is needed): "This will really dial <number> using your saved settings and ring the agent's phone first. Continue?" / "Dial now". Posts confirm:true to /test/call. Result alert: success, blocked (plain text for SUPPRESSED, OPTED_OUT, QUIET_HOURS), or provider failure; shows provider answer, the request sent, and the call log id. 429 reads "Too many test calls. You can place 5 a minute; wait a minute"; 403 and 400 messages are worded too.
- Call-update simulator (custom provider only): samples fetched from /samples (select; picking one fills payload and format), format select (JSON / Form / Query string), payload textarea, "Check this payload" posts the three draft maps to /test/simulate-update. Read-only result: would match yes/no with explanation, resulting CRM status, normalized fields list, and for unmappedStatus a "Treat it as" select plus "Add a mapping for WORD" which appends a row to the draft status table (deduped). A note says nothing was recorded. No "also record" option.
- Re-homed from the old accordion: the old "Generate Payload" (dry run of click-to-call, copied to clipboard) is covered by Preview (and its Copy button); phone and lead id fields kept in both Preview and Test call. Nothing else existed.

## UI description
1440px: three bordered cards stacked in a single column (max width follows the section): fields sit in one wrapping row (phone, lead id, button), result blocks below; simulator selects in two columns, normalized fields and match summary in two-column definition lists. 390px: fields wrap to one per row, definition lists single column, code blocks scroll inside themselves (no page horizontal scroll), buttons keep the 44px touch height of the shared Button. Accessible: every input has a label, code blocks are focusable with aria-label, results are in aria-live regions, disabled call button has aria-describedby pointing to the reason, busy buttons set aria-busy. Uses existing tokens only (light and dark).

## Gate
- tsc: clean. eslint on changed files: clean. npm run lint:crm: clean.
- Full npx vitest run: one run had 354 of 355 files pass; the one failure was tests/phone-system-ui.test.ts, from the parallel T13 work (call-updates / provider-card mid-edit); re-run passes 9/9.
- Smoke plivo: 17 passed.

## Note
testCall state and handleTestClickToCall are still in use-integrations-settings.tsx (file not mine to edit); the screen no longer uses them, so the owner/T16 can drop them.

Commits created: none (owner commits at the end)
