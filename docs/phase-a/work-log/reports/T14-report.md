# T14 report: Agent panel & popup tab, Teams tab

Status: DONE_WITH_CONCERNS (one design note, below)

## Files (under /Users/arjunh/Documents/crm/crm)
Replaced placeholder bodies:
- src/app/dashboard/settings/integrations/phone-system/agent-panel-popup-tab.tsx
- src/app/dashboard/settings/integrations/phone-system/teams-tab.tsx
Created:
- src/app/dashboard/settings/integrations/phone-system/panel-teams-helpers.ts (pure validation and row edits)
- tests/phone-system-teams-panel.test.ts (18 tests)
Not touched: section-phone-system.tsx, telephony-draft.ts, provider-card.tsx, other tabs, tests/phone-system-ui.test.ts. The root elements keep data-slot="phone-tab-agent-panel-popup" / "phone-tab-teams", so the T12 slot test still passes.

## Behaviour
Agent panel: switch "Show a phone panel to agents"; Panel URL (type=url, https, token help text); Title; Width/Height (number, 240-1600); Permissions as two checkboxes mapped through panelPermissionFlags/FromFlags to "microphone; autoplay" / "microphone" / "autoplay" / "". Messages are the server's: "Web addresses must start with https://." and "Panel width and height must be whole pixels from 240 to 1600." Also mirrors T11's rule that a token, "@" or login in the host part disables the panel.
Popup: enable switch, "can't close" checkbox, "button that opens the caller in another system" checkbox plus https URL field (disabled until checked; tokens {{phone}} {{call.id}} {{lead.id}} allowed anywhere after https://), and one sentence on who gets the popup (mapped agent, team of the dialled number, lead owner, default queue team, admins).
Teams: switch enableTeamAssignment; off = one-line explanation and no table. On = Team (SelectField, a team used in another row is disabled), Caller ID, Incoming number, Panel URL (optional override, https), Remove; "Add team" picks the first unused team and disables once every team has a row. Plivo-only note about the shared Application. Inline errors use the server's text: "Each team needs its own numbers; the same number is on two teams." (number on two teams across caller ID and incoming number; team incoming number equal to the workspace inbound number). Numbers are compared on their last 10 digits (as T9's routing does) because the client may not import phone.ts; the server stays authoritative on E.164.

## Agent popup API URL: kept and re-homed
GET /api/integrations/telephony/agent-popup?phoneNumber= is still a live, shipped route (T8 deliberately left it unchanged; in-app popup now uses the INBOUND_CALL notification and inbound-caller-context, so the URL is not needed for the in-app popup). It remains meaningful for a dialler that looks callers up in the CRM, which is the brief's wording, so it is shown as "Caller lookup address" (read-only input, Copy button, `{{phone}}` placeholder, note that it needs a signed-in CRM request), independent of provider. Origin comes from window.location via useSyncExternalStore (placeholder host during SSR).

## Concern: "panel enabled" has no draft field
telephony-draft.ts has no agentPanelEnabled, and I may not edit it. T11's server reads "on" as Boolean(agentPanelUrl) when the key is absent, so the switch is local: turning it off clears agentPanelUrl (remembered in a ref so turning it back on in the same visit restores it); on with an empty URL shows the https-required error. Functionally correct against T11. If the owner wants a persisted on/off that keeps the URL, add `agentPanelEnabled: boolean` to the draft (read as `config.agentPanelEnabled ?? Boolean(config.agentPanelUrl)`), and swap the switch binding; nothing else changes.
Also: the shell's validateTelephonyDraft is not extended (file off-limits), so these errors are inline only; the server still rejects bad values on Save with the same messages. panel-teams-helpers exports hasTeamErrors/panelErrors if the shell wants to block Save later.

## UI (from code; no browser)
1440px: Agent panel section (switch, full-width URL, Title/Width/Height in three columns, Permissions fieldset with two checkboxes, note), Incoming call popup section (switch, two checkboxes, URL field, who-gets-it paragraph), Caller lookup address (monospace read-only field with Copy). Teams: switch, help text, a five-column table (Team, Caller ID, Incoming number, Panel URL, trash), Add team below.
390px: all single column; Title/Width/Height stack; Teams rows become bordered cards with captioned fields and a text "Remove" button (same DOM, restyled by breakpoint, as the agent table); copy button shows an icon plus "Copy" at sm+, icon only below; no horizontal scroll. Labels use htmlFor, errors use aria-invalid/aria-describedby, theme tokens only (light/dark follow).

## Verification
- npx vitest run tests/phone-system-teams-panel.test.ts tests/phone-system-ui.test.ts: 27 pass.
- tsc --noEmit --incremental false clean; eslint on changed files clean; npm run lint:crm clean.
- Full npx vitest run: 356 files / 4279 tests pass. Earlier runs had transient failures not in my files (a vite transform error, an export-formats timeout, and one phone-system-ui ProviderCard assertion while T13 was editing provider-card.tsx); all cleared on re-run.
- Smoke: plivo 17 checks passed. demo-seed-smoke not run. No migrations.

Commits created: none (owner commits at the end)
