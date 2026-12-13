# Clean-up and guide pass 2 report: telephony custom connector

Status: DONE_WITH_CONCERNS (concerns below; none block the gate)

## Files (under /Users/arjunh/Documents/crm/crm)
Modified:
- src/app/dashboard/settings/integrations/use-integrations-settings.tsx: removed the `testCall`/`setTestCall` state and `handleTestClickToCall`, and their three return entries. Nothing else used them. `/usr/bin/grep` over src, tests and scripts finds no remaining reference. `copyToClipboard` stays because other code still uses it.
- src/app/dashboard/settings/integrations/section-phone-system.tsx: the inline Recent Call Logs card is replaced by `<RecentCallsCard callLogs={callLogs} />`, and five imports that became unused were dropped.
- src/app/dashboard/settings/integrations/phone-system/telephony-draft.ts:
  - `validateTelephonyDraft` now also runs panel, popup and team checks.
  - `DEFAULT_DISPOSITION_TEMPLATE` is fixed (see "Bug found and fixed").
- docs/TELEPHONY_CUSTOM_CONNECTOR.md: see "Guide".
- tests/telephony-draft.test.ts: 4 new tests.

Created:
- src/app/dashboard/settings/integrations/phone-system/call-log-notes.ts: a pure helper that turns call metadata into the outcome-push note and the unmapped status word.
- src/app/dashboard/settings/integrations/phone-system/recent-calls.tsx: `RecentCallsCard`, the old card moved here so it can be render-tested.
- tests/phone-system-recent-calls.test.ts: 5 tests.

Not touched: scripts/telephony-custom-connector-smoke.ts, server code, and the other tab files.

## 1. Dead code
The items listed above are removed. The only `click-to-call` matches left in dashboard code are UI copy and the `useClickToCall` hook used by record pages.

## 2. Recent calls table
- **Where the data comes from.**
  - Outcome push: `metadata.dispositionPush.status` (QUEUED / SENT / FAILED), written by `patchCallPush` in telephony-disposition-push.ts.
  - Unmapped status: `metadata.unmappedStatus`, written by `ingestCallUpdate` in telephony-call-updates.ts. It is `null` when the word was mapped. Metadata is merged with jsonb `||`, so a later mapped update clears it.
- **The data reaches the client.** `GET /api/integrations/telephony/call-logs` uses `listTelephonyCallLogsForTenant`, which selects `metadata`. The shared `CallLog` type leaves metadata out, so `RecentCallsCard` widens it locally (`CallLog & { metadata?: unknown }`). integrations-shared.tsx is unchanged.
- **What it shows.** Under the status badge:
  - a toned Badge: "Outcome sent" (success), "Outcome not sent" (danger, FAILED) or "Sending outcome" (info, QUEUED, which also covers waiting for a retry). An unknown state shows nothing.
  - "Unmapped status: <word>" in small muted text.

## 3. Client validation on Save
`validateTelephonyDraft` appends `panelPopupTeamProblems(draft)`, built from the pure functions in panel-teams-helpers.ts:
- **Panel URL:** `panelErrors(draft, true).url`, checked only when the URL is non-empty, because the server reads an empty address as "panel off". It covers https and the host-token/login rule.
- **Panel size:** `panel.width ?? panel.height`. This is always checked, as the server's `assertPanelSize` is.
- **Popup address:** `popupUrlError(url, true)`. It is checked whenever an address is present, because the server checks any saved `agentPopupUrl` even with the external button off.
- **Team rows:** `teamRowErrors(rows, inboundNumber)`, one message per distinct problem per row. It covers a missing team, a duplicate team, a number on two teams, a team incoming number equal to the workspace number, and an https panel URL. The rows are checked even when "Give teams their own numbers" is off, because the server's `assertUniqueNumbers` and `assertHttpsUrl` run regardless.

Messages are the tabs' own text with a location prefix, for example "Agent panel URL: …", "Agent panel: …", "Incoming call popup address: …" and "Teams, row 2: …". They appear in the save bar's alert list and the first one is shown in the toast, as before.

New tests in tests/telephony-draft.test.ts:
- https and host-token on the panel and popup, plus valid and empty addresses passing;
- panel size bounds;
- team duplicate across rows (compared on the last 10 digits);
- team incoming number equal to the workspace number;
- team https panel URL;
- one number used for both fields of a team being allowed;
- the default outcome template.

## Bug found and fixed (telephony-draft.ts)
`DEFAULT_DISPOSITION_TEMPLATE` was `{"callId":"{{call.id}}","disposition":"{{disposition}}"}`.
- `{{disposition}}` is not a merge field: only `disposition.name` and the `@disposition` alias exist.
- `draftFromServer` pre-fills the outcome body with this default. An admin who turned on "Send the outcome" without editing the body would therefore have sent an empty outcome, and the CRM id as callId.
- It now equals the server's built-in body: `{"callId":"{{call.providerId}}","disposition":"{{disposition.name}}","notes":"{{disposition.notes}}","reference":"{{call.id}}"}`.
- A test pins it.
- There are no live tenants, so no migration is needed.

## 4. Guide (docs/TELEPHONY_CUSTOM_CONNECTOR.md)
- **Banner.** The "screen is being redesigned" banner is replaced with the real layout:
  - the Provider card;
  - the tabs in screen order (Numbers & agents, Call updates (custom only), Agent panel & popup, Teams, Compliance & queues, Test);
  - the Phone system section list on narrow screens;
  - Save phone system;
  - Recent Call Logs.

  Convention: screen words in **bold**, config keys in `code` for API users.
- **Screen labels.** Tables in §3, §5, §7, §8, §9 and §11 now give the screen label next to the config key. Every label was taken from the tab files. Examples:
  - Request URL, Method, Request type (JSON body / Form fields / Query string), Headers (Add header / Replace / Keep saved), Body or fields, Phone tokens / Insert, API key, Success word, Provider call id path;
  - Inbound number, Caller ID (outbound), Default agent phone, Customer/Agent phone format, Agents table (User / Agent phone / Agent id or extension / Add agent);
  - Call-update URL / Get a new URL, Field names (the per-field labels from CALL_UPDATE_FIELD_LABELS) / Reset to the standard names, Status words / Add status / Reset to the standard list, Samples, Signed JSON endpoint (advanced) / Webhook signing secret / Rotate secret;
  - the outcome push: section "After the call: send the outcome" with the switch **Send the outcome**;
  - Show a phone panel to agents, Panel URL, Title, Width (px), Height (px), Permissions (Microphone / Play sound automatically (autoplay)), Show a popup for incoming calls, Agents can't close the popup…, Add a button that opens the caller in another system, Address to open, Caller lookup address;
  - Give teams their own numbers, Team / Caller ID / Incoming number / Panel URL (optional) / Add team;
  - Default call queue team (Compliance & queues).

  The headings "Field mapping" and "Status mapping" are renamed "Field names" and "Status words".
- **§3 checks.** Added how screen-side checks show (inline, plus the save-bar list and its location prefixes). Added rows for the client messages: agent row with no user, duplicate user, and panel host token. "isActive" is reworded as **Enabled**.
- **§3 default body.** States the pre-filled Body or fields and what an emptied box sends.
- **§5 signed curl.** Now identical to the generator's (telephony-samples.ts) and to §6: the generator's body, `"$WEBHOOK_SECRET"`, `-hex`, lower-case `content-type` / `x-webhook-timestamp` / `x-webhook-signature`, and the `export WEBHOOK_SECRET` advice. The header sentence uses lower-case names and notes they are case-insensitive. The answer line explains that ANSWER maps to completed.
- **§5 / §7 / §12.** The unmapped word and the outcome state now point to the Recent Call Logs badge and text, instead of raw metadata.
- **§8 panel switch.** Described as the screen behaves: on whenever a Panel URL is saved, and off empties the URL. `agentPanelEnabled` is mentioned as API-only.
- **§10 Test tab.** Rewritten from test-tab.tsx, test-tab-helpers.ts and the three test routes:
  - **Preview** uses unsaved settings. It never sends, dials or logs. Header values are always `••••••` and the API key is hidden. "Check before saving" lists the save-check warnings and unfilled merge fields. It shows an outcome-push block and a Plivo from/agent/customer block.
  - **Place a test call** uses saved settings and is disabled with the exact reason while changes are unsaved. It needs confirmation (exact dialog text, **Dial now**). Do-not-call, opt-out and quiet hours apply. The limit is 5 a minute per admin, with the exact 429 message. The call is logged and marked as a test. Every attempt is audited, keeping only the last 4 digits.
  - **Try a call update** is custom only and read-only. It uses unsaved Field names and Status words, shows the match, status and fields, and has the Unmapped status box with **Treat it as** and **Add a mapping for <word>**, which adds a row that must be saved.
- **§4 masking.** Corrected (see concern 1).
- **§11 example.** The settings tables and steps now use screen labels.
- **§12 troubleshooting.** Fixed "outside quiet hours" to "inside quiet hours". Added rows for "Too many test calls", a greyed-out Place test call and "Outcome not sent".
- **Leftovers.** `/usr/bin/grep -nE "\bT[0-9]{1,2}\b|TODO|\bComing\b|\bcoming\b"` on the guide finds nothing. "Incoming" was the only near-match and is a normal word.

## Gate
- `npx tsc --noEmit -p . --incremental false`: exit 0.
- `npx eslint` on the 7 changed or new code and test files: exit 0.
- `npm run lint:crm`: exit 0.
- Full `npx vitest run`: 357 files, 4289 tests, all passing on the first run.
- `npx tsx scripts/plivo-smoke.ts`: 17 checks passed.
- demo-seed-smoke was not run. No migrations. No subagents.

## UI check (from code; no browser)
- **1440px.** Recent Call Logs is unchanged except the Status cell. That cell is a `flex-col items-start gap-1` stack:
  - the status badge;
  - optionally the outcome badge (rounded-full pill, text-xs);
  - optionally "Unmapped status: <word>" in text-xs muted.

  Rows grow a little taller only for calls that carry a note. The other columns are untouched.
- **390px.** The table sits in the shared Table container (`overflow-x-auto`), so it scrolls inside its own box. The standard allows this for data tables; the page itself does not scroll sideways. The unmapped text has `max-w-48 whitespace-normal [overflow-wrap:anywhere]`, so a long or unbroken word wraps inside 12rem and cannot widen the table. The badges are short fixed labels.
- **Light and dark.**
  - The badges use the Badge `tone` variants (bg-status-success/danger/info with their -foreground tokens), which are defined for both themes.
  - The unmapped text uses `text-muted-foreground`. There are no raw colours.
  - Meaning is carried by the label text, never by colour alone.
- **Save-bar messages.** These reuse the existing destructive list beside "Save phone system" (`min-w-0`, wraps).

## Concerns
1. **Test-call result can show header values in clear.**
   - `buildClickToCallPayloadForTenant` masks only the API key in the admin request: `maskSecretTokens(request, [apiKey])`, around line 225 of telephony-click-to-call.ts.
   - Preview redacts every header value.
   - So a key typed directly as a header value is shown to the admin in the "Request that was sent" block after **Place test call**, while the rest of the screen never reveals saved header values.
   - The guide states this accurately and advises `{{connector.apiKey}}` in headers.
   - A fix is a small server change (redact header values in the test-call result), which was out of scope here.
2. **Panel switch on with an empty URL is not blocked on Save.**
   - The Agent panel tab shows "Web addresses must start with https://." when the switch is on and the URL is empty.
   - The switch is local state, because the draft has no `agentPanelEnabled`, so `validateTelephonyDraft` cannot see it. Save goes through and the panel is saved as off.
   - This carries over from the existing tab design. The fix is to add `agentPanelEnabled` to the draft and bind the switch to it.
3. **Hidden team rows.** Team rows are checked even when "Give teams their own numbers" is off, which matches the server. In that state the Teams tab hides the rows, so the only sign is the save-bar message ("Teams, row N: …"). The admin turns the switch on to fix the row.
4. **Benign circular import.** telephony-draft.ts now imports panel-teams-helpers.ts, which re-exports `panelPermission*` from telephony-draft.ts. Neither module uses the other at load time; tsc, lint and every test pass. To remove the cycle, move `panelPermissionFlags` and `panelPermissionsFromFlags` into panel-teams-helpers.ts.
5. **Copy mismatch.** The outcome-push help text in custom-request-editor.tsx (not my file) says "Recent calls", but the card title is "Recent Call Logs", which test-tab.tsx also uses. I kept the title, and the guide uses "Recent Call Logs".
6. **HANDOFF and LEDGER not updated.** docs/phase-a/HANDOFF.md and LEDGER.md are outside this brief's file list and were not updated; the coordinator should add this pass.

Commits created: none (owner commits at the end)
