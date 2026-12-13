# T13 UI report: Call updates tab and custom request editor

Status: DONE_WITH_CONCERNS (see Concerns)

## Files (under /Users/arjunh/Documents/crm/crm)
Modified:
- src/app/dashboard/settings/integrations/phone-system/call-updates-tab.tsx (filled)
- src/app/dashboard/settings/integrations/phone-system/provider-card.tsx (slot only: `CustomRequestSlot` now takes `{ draft, onChange }`, renders `CustomRequestEditor` inside a wrapper that keeps `data-slot="custom-request-slot"`; its one call site passes the two props; one import line)
Created (same folder):
- custom-connector-helpers.ts (pure: header masking and keep/restore, request-type rules, insert-at-cursor, disposition token rows, field mapping and status mapping edits, sample-to-SamplePayload mapping)
- headers-editor.tsx, request-fields.tsx, custom-request-editor.tsx, call-update-mapping-editors.tsx
Tests created: tests/phone-system-call-updates.test.ts (15 tests)
Not changed: sample-payload.tsx (its existing `{ sample, loading, error }` API already fits; no extension needed), section-phone-system.tsx, telephony-draft.ts, other tabs, the hook.

## Behaviour
- Custom request editor (Provider card, custom only): Click-to-call request (URL type=url with https hint, Method, Request type locked to Query with the reason when GET, headers, body/fields template with PhoneTokenHelp context clickToCall showing all 7 phone formats plus the T4 non-phone rows via extraRows, Insert-at-cursor buttons; API key; Success word; Provider call id path) and "After the call: send the outcome" (switch `callDispositionEnabled`; same fields on the callDisposition* draft keys; help adds disposition.* and call.* tokens). The merge-token pattern row ("{{lead.<field key>}} / ...") is left out of the insertable list and explained in the help text.
- Headers: a saved row (name and value equal to what the editor loaded) shows a fixed mask and a Replace button, and its unchanged value is what goes back on save. Replace empties the value; "Keep saved" restores it. A value typed in this session is a password input with a per-row show toggle; values that came from the server can never be revealed on this screen.
- API key: password input, "Saved. Leave blank to keep it." (blank is not sent by the server contract).
- Call updates tab: private URL in ApiBox (copy) and "Get a new URL" (the hook's handler asks for confirmation; old URL stops at once); "Save once to get your URL" when none; Field names editor (label, mapped name, placeholder = default, duplicate warning, reset); Status words editor (word, CRM status select, remove, Add status, Reset to the standard list, duplicate-word warning, case-insensitivity help); Samples loaded from GET /integrations/telephony/samples and shown with the existing SamplePayload (secret JSON, form, GET), a "save to see new field names" note when there are unsaved edits; a "Signed JSON endpoint (advanced)" disclosure holding the re-homed signing secret block (masked by default with show/copy, previous-secret note, Rotate secret using the hook's handleRotateTelephonySecret) and the signed-json sample.

## Tests
- Masked header values never appear in the markup (headers, API key, outcome headers); mask shown; Replace/Keep saved.
- Round trip: `draftFromServer` -> `draftToPayload` sends the identical header rows (click-to-call and outcome), and reloading the sent rows gives the same draft, so repeated saves do not drift; replacing one row changes only that row; removing or renaming rows behaves correctly.
- GET locks request type with the explanation and a disabled select; token insertion helper; field and status mapping helpers and render; samples mapping; the tab with and without a URL.
- Gate: tsc clean; eslint clean on the phone-system folder and the new test; `npx vitest run`: 356 files, 4279 tests; the first full run had 1 failure (phone-system-ui test expecting the slot marker), fixed by keeping the `data-slot="custom-request-slot"` wrapper, then phone-system-ui and the new file pass together (24 tests). I did not repeat the entire suite after that one-line change. `npm run lint:crm` clean. plivo smoke: 17 passed. No migrations, demo-seed-smoke not run.

## UI description (from code; no browser available)
1440px: inside the Provider card, two bordered sections stacked. "Click-to-call request": URL full width; Method and Request type side by side; headers as rows of name / value / remove in three columns; body textarea (monospace); collapsible "Phone tokens" list (token, description, example, Insert); API key; Success word and Provider call id path side by side. "After the call" has a switch; when on, the same request fields appear. Call updates tab: five blocks in order (URL with copy and Get a new URL, Field names as a two-column label/input list, Status words as word / status select / remove rows, Samples with Headers, Body, curl copy blocks that scroll inside their own box, and the collapsed Signed JSON disclosure).
390px: all grids collapse to one column; each header and status row becomes a bordered card with a full-width Remove button; icon and text buttons have 44px hit areas (min-h-11 / size-11); the long URL and code blocks wrap or scroll inside their boxes, never the page. Light and dark use existing tokens only. Every input has a label or an aria-label with its row number; disabled request type has its reason as described-by help text; warnings use aria-invalid and aria-describedby; busy states use aria-busy.

## Concerns
1. The signing secret is still returned in clear by the existing admin GET (server contract unchanged); it is masked by default with a show toggle, as the old screen was. The call-update URL is shown in full to admins, as the server does. Fully hiding the signing secret would need a server change.
2. The `CustomRequestSlot` signature now takes props; ProviderCard has no `savedDraft`, so "kept" header detection uses a baseline captured when the editor mounts (header values typed and then saved in the same session show masked, as an edited row, with no reveal). No secret is ever exposed by this.
3. Not done (files not in my list): the "Outcome sent / not sent" badge and "Unmapped status" text in the Recent calls table (section-phone-system.tsx), and dropping the old testCall state from the hook (T15). The recent calls table needs a small follow-up in section-phone-system.tsx.
4. The Test tab can reuse `custom-connector-helpers.ts` and `RequestFields` if useful.

Commits created: none (owner commits at the end)
