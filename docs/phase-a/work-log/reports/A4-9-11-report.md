# A4-9, A4-10, A4-11 report

Status: DONE_WITH_CONCERNS

## Files changed
A4-9
- NEW src/lib/server/record-contacts.ts
- src/lib/server/ai-assistant.ts (imports; record/recipient check in confirmAndSendAiDraft)
- src/app/api/ai/draft-communication/confirm/route.ts (404 / 400 mapping)
- NEW tests/record-contacts.test.ts
- tests/ai-assistant.test.ts (record-contacts mock + 2 tests)

A4-10
- NEW src/lib/server/manual-messages.ts
- src/app/api/communications/outbox/route.ts (POST only)
- src/lib/server/ai-assistant.ts (executeAiDraftSend: source MANUAL)
- src/lib/server/privileged-actions.ts (payload type cast gains source)
- src/components/views/view-row-actions.tsx (202 toast "Sent to an admin for approval"; apiFetch returns the parsed body for any 2xx)
- src/app/dashboard/settings/security/approvals/page.tsx (label)
- src/app/dashboard/settings/messaging/ai-assistant/page.tsx (title and description)
- NEW tests/manual-messages.test.ts

A4-11
- src/lib/server/ai-assistant.ts (price table, estimateAiCostUsd, constants, clamps, per-user rate limit, budget.costIsEstimate)
- src/app/dashboard/settings/messaging/ai-assistant/page.tsx (usage tab: "Estimated: ..." note when costIsEstimate)
- tests/ai-assistant.test.ts (rate-limit mock + 6 tests)

## Tests
- ai-assistant 68, record-contacts 5, manual-messages 5 and admin-only-routes all pass. tsc shows no errors in my files. eslint on my files and `npm run lint:crm` are clean.
- Full vitest: the last run had 3 failures, in tests/lead-atomic-writes, tests/lead-phone-parts and tests/partner-owner-scoping. These are lead repository tests (phone work) and are not mine. An earlier run failed campaign, webhook-outbox and export tests, and they passed on re-run, so they were transient from parallel tasks.
- Smokes: system-activity passed (27 checks). module-health passed (18 checks). demo-seed: skipped (central run). I ran it twice before the coordinator's instruction and it failed both times, with a wipe error and an assertion error, most likely from collisions on the shared smoke workspace id. No non-.cjs AI smokes exist.

## Deviations
- tests/manual-messages.test.ts wraps the communications and privileged-actions mocks in vi.hoisted. The brief's version hit a hoisting ReferenceError.
- ManualUser.isTenantAdmin is typed `boolean | null`, to match TenantUser.
- Comments contain no plan or task references.

## UI (not seen in a browser)
- Approvals label: "Send one-off message (AI-drafted or typed)".
- AI settings toggle: new title and description text only, same layout.
- Usage tab: one muted `text-xs` line above the budget alert, shown only for a model that isn't in the price list. It wraps at 390px and uses theme tokens, so it works in light and dark.
- Send message dialog: the toast is the only change.

Commits created: none (owner commits at the end)
