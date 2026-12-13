# FIX: telephony review minors TR-M3, M5, M6, M10, M11, M12

Source: `docs/phase-a/work-log/final-review/telephony-review.md`. Implementer, 2026-12-13.
No git writes, no npm install, no DB, smoke or build. Nothing was redeployed.
`telephony-settings.ts` was not touched, and no server change there was needed.
HANDOFF.md and LEDGER.md were not updated, because the brief allowed no docs edits outside the telephony guide and this report. The orchestrator should record these changes there.

Tests were written first. All 15 new tests failed before the fix and pass after it.

## TR-M3: Agent panel switch on with an empty URL is not blocked on Save. FIXED

The switch is now the draft field `agentPanelEnabled`. It is screen-only and never sent, so the server contract is unchanged: the server still reads "no `agentPanelUrl`" as off, and nothing new is stored. A switched-off panel is sent with an empty URL.

- `phone-system/telephony-draft.ts`
  - :45-48: new `agentPanelEnabled: boolean` field, with a comment.
  - :122: read as `Boolean(agentPanelUrl) && config.agentPanelEnabled !== false`, so an API-set `false` shows as off.
  - :148: added to `NEVER_SENT`.
  - :157: `draftToPayload` sends `agentPanelUrl: enabled ? url : ""`.
  - :198-201: `validateTelephonyDraft` refuses "on, no URL" with `PANEL_URL_MISSING_PROBLEM` (:212), which reads "Agent panel: enter the Panel URL, or turn the panel off." The URL's https and host rules are checked only while the switch is on, because an off panel sends no URL. Panel size is still always checked, since the server always checks it.
  - `isDraftDirty` is unchanged. It compares payloads, so turning the switch off counts as a change, and turning it back on returns to clean.
- `phone-system/agent-panel-popup-tab.tsx`
  - :40-43, :56: the local `useState`/`useRef` and `togglePanel` are removed. The switch reads and writes `draft.agentPanelEnabled`.
  - The URL stays in the draft while the switch is off, so turning it back on during the visit restores it. Saving while off still forgets the URL, the cost named in ruling LEDGER:795.
  - :83: the "Off" text now says team panels still show (this follows from TR-M10).
- Tests:
  - `tests/telephony-draft.test.ts`: added
    - the draftFromServer reading;
    - the payload never sends the switch, and blanks the URL when off;
    - Save is blocked for on with an empty or blank URL, and not blocked for off with an empty or http URL;
    - a round trip through the real server validator: an off panel is saved with `agentPanelUrl: ""` and no `agentPanelEnabled`.

    The two existing https/host assertions now set `agentPanelEnabled: true`, since their draft had a URL but the switch off.
  - New `tests/phone-system-review-minors.test.ts`: the tab shows the fields and the required error when on with no URL, and hides them when off with a URL in the draft.

## TR-M5: import cycle between telephony-draft.ts and panel-teams-helpers.ts. FIXED

- `panelPermissionFlags` and `panelPermissionsFromFlags` were moved into `phone-system/panel-teams-helpers.ts:45-54`. The re-export from `./telephony-draft` is gone, and the definitions were removed from the end of `telephony-draft.ts`.
- `panel-teams-helpers.ts` now imports only `@/lib/telephony-config`, so the cycle is gone.
- The importers (`agent-panel-popup-tab.tsx` and `tests/phone-system-teams-panel.test.ts`) already imported from `panel-teams-helpers`, so they needed no change.
- Test (`tests/phone-system-review-minors.test.ts`):
  - the helpers source has no `./telephony-draft` import;
  - the draft module no longer exports the two helpers;
  - the helpers still behave the same.

## TR-M6: "Recent calls" vs "Recent Call Logs". FIXED

- `phone-system/custom-request-editor.tsx:72` now reads "Each call's row in Recent Call Logs shows…".
- The code comment in `phone-system/call-log-notes.ts:1` was aligned too.
- The guide already used "Recent Call Logs".
- Test: a source check in `tests/phone-system-review-minors.test.ts`.

## TR-M10: a team panel URL is ignored unless the workspace URL is set. FIXED

- `src/lib/server/telephony-agent-panel.ts:62-70`:
  - An explicit `agentPanelEnabled` that is not `true` (API-only) still turns every panel off, team panels included.
  - Otherwise, the panel is on when the user's team URL or the workspace URL exists: `template = team?.agentPanelUrl || workspaceUrl`.
  - An explicit `true` behaves as before.
  - The https-only, no-token-in-host, no-userinfo and `assertSafeOutboundUrl` rules are unchanged (`renderPanelUrl`). The address still comes only from saved settings.
  - Side effect: `teamForUser` (one query) now runs even when the workspace URL is empty.
- Tests (`tests/telephony-agent-panel.test.ts`):
  - a team URL alone works;
  - a user outside that team gets no panel;
  - a team URL alone with http, a metadata IP or a token in the host stays off;
  - an explicit `false` also turns team panels off;
  - the frame route frames the team URL and ignores `?url=`.

## TR-M11: Caddy `@crmPages` sets Permissions-Policy on the frame path. FIXED in the file, NOT deployed

- `deploy/vps/caddy/Caddyfile:26`: `@crmPages not path /f/* /public-form/* /api/public/forms/* /api/integrations/telephony/agent-panel/frame`. A comment at :22-23 explains why.
- The frame route's own `Permissions-Policy` (microphone for the panel's origin) now reaches the browser without Caddy changing it. `next.config.ts` already excluded this path from `SECURITY_HEADERS`, so it was not changed.
- Test (`tests/telephony-agent-panel.test.ts`, the Caddyfile case):
  - asserts the new `@crmPages` exclusion;
  - asserts that the only matchers in the CRM site block that set `Permissions-Policy` are `@crmPages` and the form-only `@formEmbeds`.
- **Still to confirm after the owner redeploys or reloads Caddy:** `curl -sI https://<app>/api/integrations/telephony/agent-panel/frame -H 'Cookie: …'` should show exactly one `Permissions-Policy`, and it should contain the panel origin.

## TR-M12: outcome push ignores a module switched off, and enqueue failures are lost. FIXED

All changes are in `src/lib/server/telephony-disposition-push.ts`.

- **Module off at send time** (:220-227): after the settings and call checks, `isModuleEnabledForTenant(tenantId, "TELEPHONY")` is checked, as in `telephony-call-updates.ts`.
  - When the module is off, the outbox row becomes `CANCELLED` with error `MODULE_OFF`, nothing is sent, and the call's `metadata.dispositionPush` is patched to `{status: "CANCELLED", reason: "MODULE_OFF"}`.
  - A cancelled push shows no badge, so the stale "Sending outcome" disappears.
  - The settings-changed cancel at :216-218 now also patches `CANCELLED`/`PUSH_DISABLED`, for pushing (non-Plivo) calls only, so it gets the same badge clean-up.
- **Enqueue failure** (:53-85):
  - The outbox insert is wrapped in a try/catch. A failure is logged with `logEvent("error", "TELEPHONY_DISPOSITION_ENQUEUE_FAILED", {tenantId, callLogId, dispositionId, error})`.
  - The call is marked `{status: "FAILED", reason: "ENQUEUE_FAILED", attempts: 0}`, so it shows "Outcome not sent". The mark is written outside any caller transaction, best effort; if it also fails, `TELEPHONY_DISPOSITION_ENQUEUE_MARK_FAILED` is logged.
  - With no caller transaction (today's only caller, `dispositions.ts:376`), the function returns `null`. With a caller `client` it re-throws, so a caller's rollback is not hidden.
  - A successful enqueue's `QUEUED` patch now sets `reason: null`, so an old reason does not linger.
- Retries (5 tries at 1/5/30/120 min), the immediate fail on an unsafe address or a missing disposition, the atomic outbox claim and the ids-only payload are all unchanged. So is the no-duplicate behaviour: one outbox row per disposition, and nothing re-enqueues.
- **Not changed:** `dispositions.ts:376` still has `.catch(() => undefined)`, because that file is outside my list. Insert failures no longer reach it silently: they are handled and logged inside `enqueueDispositionPush`. A failure in the earlier settings or call lookup would still be swallowed there without a log. The fix is a one-line log in that catch, if the owner wants it.
- Tests (`tests/telephony-disposition-push.test.ts`, which now mocks `module-entitlements` and `logger`):
  - module off cancels with `MODULE_OFF`, sends nothing and patches the call;
  - the settings-off cancel patches the call;
  - an insert failure marks the call FAILED/ENQUEUE_FAILED, logs, and returns null;
  - a failure of both the insert and the mark logs and does not throw;
  - with a caller transaction, it logs and re-throws.

## Guide (`docs/TELEPHONY_CUSTOM_CONNECTOR.md`), only for sentences these fixes made wrong

- :398: describes the switch row: off saves the URL empty, and on with no URL is refused with the new message.
- :403: a team URL works on its own, even with the workspace switch off, and takes title, size and permissions from the tab.
- :405: API `agentPanelEnabled: false` turns team panels off too. Without it, a rep's panel is on when their team or the workspace has a URL. The screen never sends the field, so a save from the screen removes an API-set value.
- :370-371: adds the enqueue failure (badge, reason and log line) and cancellation at send time (push off, connector changed, or module disabled; no badge).
- :374, :572: "Outcome not sent" also covers "could not be queued".

## Verification (Node v24.24.0)

- `npx tsc --noEmit -p . --incremental false`: **3 errors, all outside my files**, in `scripts/storage-copy-local-to-s3-smoke.ts` (lines 95, 127 and 130, `ProcessEnv` is missing `NODE_ENV`). That file belongs to the storage agent, whose work is in progress. My files have no errors.
- `npx eslint` on the 7 changed source files and 4 test files: **clean (exit 0)**.
- Targeted vitest on 10 files: **567/567 pass**.

| Test file | Tests |
|---|---|
| `telephony-draft` | 22 |
| `phone-system-review-minors` (new) | 5 |
| `telephony-agent-panel` | 27 |
| `telephony-disposition-push` | 18 |
| `phone-system-teams-panel` | 18 |
| `phone-system-ui` | 9 |
| `phone-system-call-updates` | 15 |
| `phone-system-test-tab` | 13 |
| `webhook-outbox` | 28 |
| `client-phone-bundle` | 412 |

The aws-sdk failure from the review's run did not occur.

Not run, per the brief: the full suite, `npm run build`, smokes, and anything touching a DB.

## Files changed

- `src/app/dashboard/settings/integrations/phone-system/telephony-draft.ts`
- `src/app/dashboard/settings/integrations/phone-system/panel-teams-helpers.ts`
- `src/app/dashboard/settings/integrations/phone-system/agent-panel-popup-tab.tsx`
- `src/app/dashboard/settings/integrations/phone-system/custom-request-editor.tsx`
- `src/app/dashboard/settings/integrations/phone-system/call-log-notes.ts` (comment only)
- `src/lib/server/telephony-agent-panel.ts`
- `src/lib/server/telephony-disposition-push.ts`
- `deploy/vps/caddy/Caddyfile`
- `docs/TELEPHONY_CUSTOM_CONNECTOR.md`
- `tests/telephony-draft.test.ts`, `tests/telephony-agent-panel.test.ts`, `tests/telephony-disposition-push.test.ts`, `tests/phone-system-review-minors.test.ts` (new)
