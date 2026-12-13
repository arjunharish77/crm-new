# T11 report: agent panel (wrapper frame route, headers, dock)

Status: DONE

## Files changed
Created:
- src/lib/server/telephony-agent-panel.ts
- src/app/api/integrations/telephony/agent-panel/route.ts
- src/app/api/integrations/telephony/agent-panel/frame/route.ts
- src/components/telephony/agent-panel-dock.tsx
- tests/telephony-agent-panel.test.ts

Modified:
- src/components/layout/dashboard-layout.tsx (mounts `<AgentPanelDock />` once)
- next.config.ts (general header rule's source excludes the frame path)
- deploy/vps/caddy/Caddyfile (`@appPages` excludes the frame path)

No migrations. demo-seed-smoke not run.

## Behaviour
- `agentPanelForUser`: reads the workspace settings, team override via `teamForUser`, agent via `resolveAgentForUser`. Tokens rendered with `renderTokens(..., { escape: "url" })`; unresolved `{{...}}` become empty. A workspace with no `agentPanelEnabled` reads it as `Boolean(agentPanelUrl)`. Permissions parse from list or text, filtered to microphone/autoplay (missing = both, matching the UI default). Size 240-1600, defaults 420x620.
- Frame route: `requireCurrentUser`, then settings, then wrapper HTML with `agentPanelFrameHeaders`. When off/unsafe/module off it returns a small "Phone panel isn't set up" page with a strict CSP (`default-src 'none'`, no frame-src), because the path no longer receives next.config's CSP.
- View route returns only `AgentPanelView` (no URL).
- Dock: launcher "Phone" (Headset, `aria-expanded`) at bottom-left `bottom-16`, above the call chip (`bottom-4 left-4`); docked non-modal `<aside aria-label={title}>` at `bottom-28`, sized `min(width, 100vw-32px)` x `min(height, 100dvh-10rem)` (a little less than the brief's 6rem to clear the launcher and chip). Iframe stays mounted, panel is hidden by class when collapsed. Minimise button has an accessible name. z-40, same level as the call chip and the inbound popup (popup is bottom-right, so no overlap).
- UI described, not seen in a browser: pill button bottom-left; click opens a bordered, shadowed card with a title bar and the softphone below; collapse hides it while the frame keeps running; uses theme tokens (bg-card, border) so light/dark follow the app; on 390 px width the card is capped to viewport minus 32 px.

## Security proofs (tests/telephony-agent-panel.test.ts)
- Host rules reuse `assertSafeOutboundUrl` from outbound-request-guard.ts, run on the rendered URL at read time. Disabled (panelUrl null) for: http, empty, switched off, `javascript:`, 127.0.0.1, 169.254.169.254, 10.0.0.5, localhost (real guard, not mocked, for these).
- A token in the host part, or credentials (`user:pw@`) in the URL, disables the panel, so a token value can't change which server is framed.
- Frame headers: origin is re-parsed, so a path, quote, space or `; frame-src *` can't inject directives (test).
- Query-string proof: the frame route is called with `?url=`, `?panelUrl=`, `?src=` pointing at evil.example.net; the HTML, CSP and Permissions-Policy contain only the saved panel. The route never reads the request URL.
- Frame route needs a signed-in user (401 otherwise) and the saved URL is the signed-in user's tenant's (settings are read by `user.tenantId`).
- View route never returns the panel URL (test).
- Iframe is `sandbox="allow-scripts allow-same-origin allow-forms allow-popups"`, `referrerpolicy="no-referrer"`, URL and title HTML-escaped.

## Verification
- `npx vitest run tests/telephony-agent-panel.test.ts`: 22 passed.
- tsc `--incremental false`: clean. eslint on changed files: clean. `npm run lint:crm`: clean.
- Full `npx vitest run`: first run had 1 failure in the webhook-outbox/disposition-push test (T10's parallel area, not mine); re-run: 350 files / 4195 tests, all passed.
- `npm run build`: succeeded. Built `.next/routes-manifest.json` shows the general header rule with the new source; testing its regex: frame path does NOT match, `/dashboard` and `/api/integrations/telephony/agent-panel` match.
- Smokes (one at a time): contextual-prefill 13 checks passed; plivo 17 checks passed.
- Not done: the brief's live `curl -sI` against `npm run start` (no session token available here) and the browser manual check.

## Deviations / notes
- Dock height uses `100dvh - 10rem` instead of `6rem` (see above).
- Empty-state wrapper uses its own strict CSP rather than the app default, since Next no longer attaches one to that path and the app CSP's `frame-src 'self'` would be pointless there.
- Nested permissions: the CRM page's `microphone=(self)` does not list the panel origin; the wrapper's header grants it to the panel. This follows the Permissions Policy inheritance rule (checked against the immediate parent), but only the browser manual check proves it.

## Deploy note
The Caddyfile change takes effect only after Caddy is redeployed/reloaded. Until then, Caddy still replaces the CSP on the frame path with its app CSP (no frame-src), so the panel will not load in production. next.config applies at the next web build.

Commits created: none (owner commits at the end)
