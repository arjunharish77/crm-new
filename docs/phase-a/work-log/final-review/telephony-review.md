# Final review: telephony rework (T1–T18)

Reviewer: independent final reviewer (read-only), 2026-12-12.
Scope: the uncommitted telephony rework. That is migrations 0164/0168, `src/lib/server/telephony-*.ts`, the telephony parts of `plivo.ts`, `dispositions.ts`, `voice-bot-calls.ts` and `webhook-outbox.ts`, `uuid.ts`, `src/lib/telephony-config.ts`, `telephony-popup.ts`, `phone-token-names.ts`, every route under `src/app/api/integrations/telephony/**`, the phone-system settings screen, the agent-panel dock, the inbound popup provider, the Caddyfile and next.config changes, the two smokes, and `docs/TELEPHONY_CUSTOM_CONNECTOR.md`.
Storage files were not judged, because another agent is editing them.

Method: I read the code paths end to end against HANDOFF §4, the plan header in t-telephony.md and the rulings in the LEDGER. I ran tsc and the targeted vitest (results at the end). I ran no DB, smoke or build.

## Summary

| Severity | Count |
|---|---|
| Critical | 0 |
| Important | 3 |
| Minor | 16 |

**Verdict.** The core of the rework is sound:
- The secret call-update URL is built correctly: a 256-bit token, a constant-time compare, one 404 for every refusal, rotation that takes effect at once, and no token in the logs.
- The signed endpoint verifies the raw body.
- Every custom-connector request goes through `sendTelephonyRequest` → `safeOutboundFetch`, with pinned DNS, no redirects and a cap on the response size.
- No secrets are copied into the outbox.
- The agent-panel wrapper emits only a parsed origin.
- Popup routing follows the owner's order exactly.

Three Important issues remain:
1. The **Enabled** switch does not stop custom-connector click-to-call.
2. The inbound popup now copies a caller context that ignores record access (lead, opportunity amounts, activity notes) to whole teams and admin lists.
3. The workspace call-log list (and the caller-lookup route the new tab advertises) still returns every call to any signed-in user. The ledger flagged this at line 212, and it was never fixed.

All three are small server fixes. No finding blocks the migrations, which are safe and idempotent.

---

## Important

### TR-I1. Custom-connector click-to-call ignores the Enabled switch (`isActive`)
**Evidence.** `src/lib/server/telephony-click-to-call.ts`. Plivo checks the switch:
```ts
107  } else if (kind === "plivo" && !dryRun) {
110      if (!user.tenantId || !(settings as any)?.isActive) throw new Error("PLIVO_NOT_ACTIVE");
```
The custom branch does not:
```ts
147  } else if (kind === "custom" && template.url && !dryRun) {
148    executed = true;
```
By contrast, the call-update receiver (`telephony-call-updates.ts:294`, `if (!setting.isActive) return { ok: false, reason: "INACTIVE" }`) and the outcome push (`telephony-disposition-push.ts:36`, `row.isActive === true`) both honour the switch. The guide (§3 table, "**Enabled** … Turn on when you are ready") implies the same for dialling.

**Failure scenario.** An admin switches the connector off, for example because the dialler's key leaked, the provider is down, or the contract has ended. Reps' call buttons keep sending requests, with the saved API key and headers, to the dialler URL. Inbound updates for those calls are then refused (404, INACTIVE), so the call rows stay "dialing" forever. This behaviour predates the rework (the old universal branch also skipped the check), but T3/T5 made the switch a first-class setting ("every setting works").

**Fix.** In the custom branch, require `settings.isActive` for rep calls. When it is off, fall through to the existing "not-attempted" attempt log, as an unconfigured provider does. Decide whether `options.test` (Test tab) may still dial while the switch is off, so a connector can be tested before it is enabled, and say so in guide §10. Add one unit test.

### TR-I2. The inbound popup sends a tenant-wide caller context to every recipient, ignoring record access (widened by T8)
**Evidence.** `src/lib/server/telephony-webhook.ts:199-226`:
```ts
const context = await getInboundCallerContextForTenant({ id: actor.id, tenantId }, phoneNumber);
...
for (const userId of recipients.userIds) {
  await createUserNotification({ ..., data: { type: "INBOUND_CALL", callLogId: callLog.id, context, popup, routedBy: recipients.reason } ... });
```
`src/lib/server/inbound-caller-context.ts:39-100` builds `context` with tenant-only queries:
- up to 5 matching leads (name, email, phone, owner);
- their opportunities (`title`, `amount`, stage);
- partner profiles;
- the last 10 activities, including **`notes`**;
- recent calls.

No `getLeadForTenant` scoping and no `maskFieldsForUser` are applied. `inbound-call-popup-provider.tsx:193-290` renders all of it.

**Failure scenario.** A call to a team's number (rule 2) or from an unknown or unowned number (rule 4) reaches up to 25 team or queue members. Each of them gets, stored in their own Notification row, the activity notes and opportunity amounts of leads they cannot open under OWN scope or field permissions. Before T8 only one actor received the context (the mapped agent, or the oldest user, usually an admin). T8's fan-out turned this into a record-access bypass for whole teams. `call-log-access.ts` then also grants each recipient read access to the call itself (by design).

**Fix (smallest).** Keep only `phoneNumber` and the lead ids and names in the notification payload. Have the popup fetch the details through an access-checked endpoint for the signed-in user (a scoped variant of `getInboundCallerContextForTenant` that runs `getLeadForTenant`/`getOpportunityForTenant` and `maskFieldsForUser`). The alternative is to build the context per recipient, which costs N queries per call.

### TR-I3. Telephony read routes ignore record access: the call-log list (known, still open) and the caller lookup now advertised in the UI
**Evidence.** `src/app/api/integrations/telephony/call-logs/route.ts:6-11` has no access gate. It returns `listTelephonyCallLogsForTenant` (`telephony-settings.ts:217-230`): the newest 500 calls of the **whole workspace**, with numbers, `recordingUrl`, lead and opportunity ids, and `metadata` (agent phone, caller ID, raw numbers, outcome-push state). Only the admin settings page calls it (`use-integrations-settings.tsx:179`).

`src/app/api/integrations/telephony/agent-popup/route.ts` → `getAgentPopupContextForTenant` (`telephony-settings.ts:293-311`) looks a lead up by phone with a raw tenant query (only the fields are masked) and returns the tenant's last 20 calls with that number. T14 added a **Copy** button for this address ("Caller lookup address"), and guide §8 documents it.

LEDGER line 212 recorded the call-log list as "carry to phase A / final review — SECURITY". P11 added the per-call `call-logs/[id]` with proper access, but the list was never gated.

**Failure scenario.** Any signed-in user of the workspace (an OWN-scope counsellor, or a partner login if partners can reach `/api/integrations/*`; that part is unverified) calls `GET /api/integrations/telephony/call-logs?limit=500`. They get every call's numbers and recording links. A custom dialler's recording links are often public, unauthenticated URLs. The same user can also enumerate leads they cannot open by phone number through `agent-popup`.

**Fix.** Gate the list's GET with `hasIntegrationsAccess`, since its only caller is the admin screen. For `agent-popup`, use `getLeadForTenant(user, …)` on the matched id (return `lead: null` when the user can't open it), and filter `recentCalls` to calls the user may see, or to admins.

---

## Minor

### TR-M1. The test-call result (and every admin click-to-call response) shows header values in clear (HANDOFF concern 1)
`telephony-click-to-call.ts:225,240`: `const adminRequest = request ? maskSecretTokens(request, [apiKey]) : null; … request: … showProviderDetails ? adminRequest : null`. Only the API key is masked. The preview masks every header value (lines 296 and 302).
Impact: the same admins can already read these values through the settings GET (TR-M2), so this is consistency and hardening, and the guide documents it (§4). Fix: after `maskSecretTokens`, replace each `template.headers` key's value with `REDACTED`, as `previewClickToCallRequest` does, and drop the §4 caveat.

### TR-M2. The admin settings GET returns header values and the current signing secret in clear (HANDOFF concern 6, accepted in the T13-UI ruling)
`telephony-secrets.ts:63-72` (`webhookSecret: openStoredSecretOrNull(...)`, `clickToCallHeaders: openClickToCallHeaders(...)`).
This is admin-only and within the ruling. Hardening: make header values write-only, as the API key is (send `hasValue`, and on save treat a blank value for an unchanged key as "keep"; `mergeDraftOverSaved` already has this logic). Return the signing secret only from the rotate call. Not needed for go-live.

### TR-M3. With the Agent panel switch on and the URL empty, Save is not blocked (HANDOFF concern 2)
`telephony-draft.ts:190` pushes a problem only when `draft.agentPanelUrl.trim() && panel.url`. The switch is local state (`agent-panel-popup-tab.tsx:42`).
Impact: the server reads "no URL" as off, so it saves an off panel while the switch shows on until the page reloads. No security effect. Fix: block when `panelOn && !url`, by lifting `panelOn` into the draft as an unsent field.

### TR-M4. Hidden team rows are validated while "Give teams their own numbers" is off (HANDOFF concern 3)
`telephony-draft.ts:195` and the server (`telephony-settings.ts:152-157`) both validate `teamTelephony` regardless of the switch. Client and server agree, so blocking Save is correct.
The only problem is UX: the rows are hidden, and the error appears only in the save bar ("Teams, row N: …"). Fix: show the rows read-only when the switch is off, or add "turn on Give teams their own numbers to edit" to the message.

### TR-M5. Benign import cycle (HANDOFF concern 4)
`telephony-draft.ts:7` imports `panel-teams-helpers.ts`, which re-exports from `./telephony-draft` (line 46). The cycle only touches functions and nothing runs at module load, so it is harmless. Fix: move `panelPermissionFlags`/`panelPermissionsFromFlags` into `panel-teams-helpers.ts`, or have the tab import them directly.

### TR-M6. Copy: "Recent calls" vs "Recent Call Logs" (HANDOFF concern 5)
`custom-request-editor.tsx:72` says "Each call's row in Recent calls…", but the card title is "Recent Call Logs" (`recent-calls.tsx:19`). Fix: use one name.

### TR-M7. Correlation race and the INBOUND default can produce a duplicate row and a false "Incoming call" popup
`telephony-click-to-call.ts:171-176` stores `providerCallId` only **after** the provider's response. `telephony-call-updates.ts:196`:
```ts
const direction = update.direction ?? (row || update.crmCallId ? null : "INBOUND");
```
Scenario: the workspace relies only on the call-id path (it does not echo `{{call.id}}`), and the dialler's first callback arrives before line 176 runs. That callback could also carry no direction, or an id that can't be read. Either way it matches nothing and creates a new row with direction **INBOUND**. That fires `handleNewInboundCall`, so the rep's own outbound call pops up as "Incoming call" for the lead owner, queue or admins. Line 176 then writes the same `providerCallId` onto the original row. Later updates match `order by "createdAt" desc` (the newer, wrong row), so the click-to-call row stays "dialing".

A related point: lead matching runs only when the row is created (`!row`). If an inbound call's first update has no `from`, it is never linked later.

The guide (§5, §12) already tells admins to echo `{{call.id}}`, which avoids the race. Fixes:
1. When an update carries a provider id but no direction, try `metadata->>'requestUuid'`/`"providerCallId"` once more after a short delay, or default to `null` (stored as OUTBOUND) instead of INBOUND when no direction was sent.
2. Run lead matching on update when `row.leadId` is null and `fromNumber` arrives.

### TR-M8. A malformed setting id in the secret URL returns 500, not the uniform 404
`telephony-call-updates.ts:288-291` queries `where id = $1` against `IntegrationSetting.id uuid` (`db-bootstrap/base-schema.sql:1105`) with `String(input.settingId).slice(0, 64)`. A non-uuid id raises an "invalid input syntax for type uuid" error, which the route's catch returns as `serverError(...)` (500). It also logs the attacker-supplied id.
This confirms nothing about tokens, but it breaks the "every refusal is the same 404" contract in guide §5 and the plan. Fix: `if (!asUuidOrNull(input.settingId)) return { ok: false, reason: "NOT_FOUND" }` (`uuid.ts` already exists).

### TR-M9. The `@alias` pass rewrites text inside already-merged values
`telephony-request.ts:61-65`:
```ts
let result = renderTokens(template, tokens, { escape, unresolved });
for (const alias of longestAliasesFirst(Object.keys(tokens))) result = result.split(alias).join(escapeToken(tokens[alias], escape));
```
Aliases are replaced across the whole rendered result, including lead-controlled values such as `{{lead.email}}` and `{{lead.name}}`.
Scenario: a lead whose email is `asha@phonepe.com`, in a JSON, form or header template. The `@phone` alias (→ `lead.phone.dashed`) matches, so the dialler or the outcome push receives `asha+91-9876543210pe.com`. A public-form lead named `x @CallbackUrl` would likewise inject the secret call-update URL into the body. That only reaches the dialler, which already receives it, so there is no leak. URL fields are safe because `@` is encoded there.
Fix: before rendering, turn aliases in the template into `{{canonical}}`, matching only when the alias is not followed by `[A-Za-z0-9]`. Then render once.

### TR-M10. A team's panel URL is ignored unless the workspace panel URL is also set
`telephony-agent-panel.ts:62-68`:
```ts
const on = config.agentPanelEnabled === undefined ? Boolean(workspaceUrl) : config.agentPanelEnabled === true;
if (!on) return disabled();
const team = await teamForUser(...); const template = (team?.agentPanelUrl || workspaceUrl).trim();
```
Turning the workspace switch off empties `agentPanelUrl` (the ruling at LEDGER line 795), which also disables every team's panel. The Teams tab still accepts team panel URLs, and guide §8/§9 says the team address "is used instead of the workspace one". Fix: compute `on` as `Boolean(workspaceUrl || team?.agentPanelUrl)` when `agentPanelEnabled` is undefined, or say in the Teams tab that team panels need the workspace panel on.

### TR-M11. Caddy still sets its own Permissions-Policy on the agent-panel frame path (unverified effect)
`deploy/vps/caddy/Caddyfile:25-26`: `@crmPages not path /f/* /public-form/* /api/public/forms/*` → `Permissions-Policy "… microphone=(self) …"`. The frame path is excluded from `@appPages` (CSP/XFO) but **not** from `@crmPages`.
The wrapper's own `microphone=(self "<panel origin>")` is what lets the cross-origin softphone use the microphone (the Permissions Policy inherited-policy check is made against the parent document's declared allowlist). Whether this breaks depends on how Caddy merges the two values: if Caddy replaces the upstream value, the softphone's microphone is blocked; if it appends, last-wins parsing probably keeps the wrapper's value.
To confirm after the Caddy redeploy: `curl -sI https://<app>/api/integrations/telephony/agent-panel/frame -H 'Cookie: …'` and check for exactly one `Permissions-Policy` that contains the panel origin. Fix: add `/api/integrations/telephony/agent-panel/frame` to the `@crmPages` exclusion as well.

### TR-M12. Outcome push: no Telephony-module check at send time, and enqueue failures are lost silently
- `telephony-disposition-push.ts:197-206` cancels only when `pushesOutcomes`/`callPushes` fail. A push queued before the platform admin disabled the TELEPHONY module is still sent. Subscription deliveries cancel on `DATA_PLATFORM` off, and automation webhooks cancel on `AUTOMATIONS` off (`webhook-outbox.ts:152,256`).
- `dispositions.ts:376`: `enqueueDispositionPush(...).catch(() => undefined)` runs outside the disposition insert's transaction, with no marker. If the insert into the outbox fails, the call shows no push badge and nobody knows.

Fixes:
- Add `if (!(await isModuleEnabledForTenant(tenantId, "TELEPHONY"))) → CANCELLED`.
- On an enqueue error, patch `metadata.dispositionPush = { status: "FAILED", reason: "ENQUEUE_FAILED" }`.

At-least-once delivery after a lost lease (5 minutes) can repeat a push. Every push carries `{{call.id}}`, so the dialler can de-duplicate on `reference`. Consider documenting that, or sending the outbox row id as an `Idempotency-Key` header.

### TR-M13. A Plivo click-to-call from an opportunity logs the call without its lead
`telephony-click-to-call.ts:127` passes `leadId` (the input), not `effectiveLeadId`, to the Plivo `recordTelephonyCallEvent`. The custom branch (line 155) and the attempt-log fallback (line 209) use `effectiveLeadId`, and the compliance gate (line 99) does too. The result is that a Plivo call made from an opportunity is missing from the lead's call history, and its call activity sits only on the opportunity. Fix: use `effectiveLeadId` on line 127.

### TR-M14. The signed endpoint trusts `leadId`/`opportunityId` from the body without a tenant check (pre-existing)
`telephony-call-updates.ts:267-268` pass the body's ids straight to `recordTelephonyCallEvent`, which stores them (`"leadId" = coalesce($9, "leadId")`). The body is HMAC-signed with the workspace's own secret, so only that workspace's integrator can do this. A foreign or unknown id is stored on the call row, and the activity step then fails (`assertActivityLinksAllowed`) **after** the row is written, so the caller gets a 500. Fix: check that each id exists in the tenant (`select 1 from "Lead" where id = $1 and "tenantId" = $2`) and drop it otherwise.

### TR-M15. Guide inaccuracies against the code
`docs/TELEPHONY_CUSTOM_CONNECTOR.md`:
- **:148 and :470** say only workspace admins can rotate the URL or use the Test tab. The code allows `hasIntegrationsAccess`/`hasTelephonyAdminAccess`, which includes roles with Integrations = Full (`call-update-token/rotate/route.ts:6-9`, `test/*/route.ts`). Fix: say "workspace admins and roles with Integrations = Full".
- **:196** says "A call's first final outcome is kept". `telephony-webhook.ts:332-333` blocks only terminal → non-terminal changes, so terminal → terminal is allowed (completed → busy). Fix: "a final outcome is never turned back into ringing or dialing".
- **§5 "Incoming calls" / §8 Popup** don't say that the popup is created only on the **first** update of a new inbound call (`handleNewInboundCall`, new rows only). With a dialler that reports only at hang-up (the MCube style in §11), the popup appears after the call has ended. Add one sentence so customers expect this.

### TR-M16. Smoke coverage gaps (the smokes that exist are meaningful)
`scripts/telephony-custom-connector-smoke.ts` proves, against a real DB:
- the transport seam;
- the form request with the mapped agent, the team caller ID and the secret callback URL;
- `providerCallId` storage;
- echo and provider-id matching;
- case-insensitive status mapping;
- JSON, form and GET;
- inbound lead linking;
- all popup reasons except agent mapping;
- the wrong token returning 404 with nothing written;
- the activity source.

It does not cover:
- rotation (the old URL 404s at once);
- `isActive` off (receive 404, and TR-I1);
- an outcome push end to end through `processWebhookOutboxRow`;
- the signed endpoint.

`scripts/plivo-smoke.ts` does not cover T9's team ringing (several `<Number>` elements, team caller ID). It changed by only 2 lines. The unit tests cover parts of this. Add a few checks when convenient.

---

## Checked and found correct (coverage)

**Secret call-update URL**
- Token: `randomBytes(32)` hex in code; the backfill uses two `gen_random_uuid()` (244 bits).
- The setting is loaded pre-tenant by id with `queryOneAsSystem`.
- `timingSafeEqual` runs after the length check.
- Order: token → isActive → provider kind → module → rate limit (600/min per setting, after auth, so it can't be used against other tenants) → parse.
- The workspace comes from the setting, and the call is matched only within that tenant (`provider <> 'plivo'`), so the URL can't touch Plivo rows.
- The body is capped at 64 KB, both the declared length and the actual bytes.
- Only the setting id is logged, never the token.
- `/api/integrations/telephony/webhook/` is exempt from the Fetch-Metadata check (`proxy.ts:24`).
- The token lives in its own column, so a settings save never sends or overwrites it.

**Rotation**
- `rotateCallUpdateTokenForTenant` updates the column and audits.
- Each request reads the token fresh, with no cache, so the old URL stops at once.
- `ensureCallUpdateToken` uses `coalesce`, so it is race-safe.

**Signed JSON endpoint**
- The HMAC is computed over `timestamp.rawBody`, read with `request.text()` before parsing.
- 5-minute window; hex constant-time compare; 24 h grace for the previous secret.
- Both secrets are sealed at rest.
- `provider: plivo` is refused.

**SSRF**
- Click-to-call, the test call and the outcome push all use `sendTelephonyRequest` → `safeOutboundFetch`: guard immediately before the call, pinned lookup, `redirect: "manual"` (a 3xx is not ok), timeout, size cap.
- At save: `https:` after replacing tokens, plus `assertSafeOutboundUrl`.
- The test seam throws in production, and `no-bare-fetch.test.ts` passes.
- Preview and simulate never send.
- `UnsafeDestinationError` fails the outcome push at once.
- Rep-visible error messages are generic.

**Secrets**
- Header values and the API key are sealed with `sealSecret` (idempotent).
- The at-rest backfill helpers cover the new fields.
- The API key is never returned (`hasConnectorApiKey` only).
- It is masked, raw and URL-encoded, in preview and test results.
- The preview masks all header values.
- Rep click-to-call responses carry no request, URL or raw body (`showProviderDetails`).
- The outbox stores only `{dispositionId, callLogId}`, and the request is rebuilt at send time.
- The samples route, which embeds the token, is admin-only with `no-store`.

**Agent panel**
- The frame route reads nothing from the query string and uses only the saved workspace or team URL.
- Tokens are allowed only after the host, so a `{`, `}` or `@` in the authority means the panel is off.
- Userinfo is refused; https is required; `assertSafeOutboundUrl` runs on every load.
- The CSP `frame-src` is the parsed `URL.origin`, so nothing can be injected into it.
- Headers: `default-src 'none'`, `frame-ancestors 'self'`, `X-Frame-Options: SAMEORIGIN`, `no-store`. The title and src are HTML-escaped.
- The iframe sandbox omits top-navigation; `referrerpolicy=no-referrer`.
- `next.config.ts` and Caddy `@appPages` exclude exactly this path. TR-M11 covers `@crmPages`.
- The dock iframe has `allow="microphone; autoplay"`.
- The JSON route returns the view only, never the panel address.

**Test-call route**
- Admin gate, `confirm: true`, 5/min per user, audit in `finally` (last 4 digits only), saved settings only, the compliance gate applies.

**Admin gating**
- Settings GET/POST, rotate, test/*, samples and simulate all use the integrations-admin rule, consistent with A6 and the other integration routes.
- Settings GET/POST are gated.

**Tenant isolation in settings validation**
- `assertIdsInTenant` covers the user and team ids in mappings and team rows.
- `getLeadForTenant`/`getOpportunityForTenant` run for click-to-call, preview and test-call lead ids.
- Dispositions: `getCallLogForUser` on `callLogId` (throws when forbidden) before the scoped lead and opportunity checks.
- Every disposition-push query is tenant-filtered.

**Popup routing (owner decision 4 and T8)**
- Mapped agent → team of the dialled number (the owner is preferred when on that team) → lead owner → queue team → admins. Active users only, at most 25.
- `enableAgentPopup: false` skips the popup but keeps the queue routing.
- `hideClose` auto-dismisses when the call becomes terminal.
- The external URL is https-only, with the values URL-escaped server-side and re-checked client-side (`readPopupOptions`), opened with `rel="noopener noreferrer"`.

**Teams (T9)**
- Team caller ID comes from the primary team, then other teams by name, only while the team switch is on. It is used by both the custom and the Plivo branches (`startPlivoCall(..., callerId)`, `answerXml` from `metadata.callerId`).
- Plivo inbound rings the owner if they are on the team, else up to 10 member phones (`MAX_RING_TARGETS`, `<Number>` per target, XML-escaped).
- On team calls the team number is shown to agents.
- Numbers must be unique across teams, and a team's incoming number can't be the workspace inbound number.

**Status and field mapping**
- Case-insensitive.
- The workspace mapping comes first, then CRM words pass through.
- Unmapped words keep the row's status and are saved as `metadata.unmappedStatus`.
- Field paths are dotted, matching ignoring case, `_` and `-`.
- A crmCallId must be a UUID.
- Recording URLs are limited to `http(s)` and at most 2,000 characters.
- Durations accept seconds or H:MM:SS; times accept epoch 10/13 digits, ISO with a zone, or local wall time in the workspace time zone.

**Lead matching**
- `findSingleLeadByPhone` compares exact E.164 digits and never guesses between several matches.
- Plivo uses the same helper.

**Compliance**
- DND suppression, opt-out (with `effectiveLeadId`) and quiet hours (default on, 21:00–09:00 in the workspace time zone) run before any call is logged or sent, the test call included.

**Outcome push**
- The outbox claim and lease are shared.
- A suspended tenant is excluded in `processWebhookOutbox`.
- Settings are re-checked at send.
- 5 tries (1/5/30/120 min).
- `attemptLog` entries; `metadata.dispositionPush` badges.
- Only 500 characters of the response are kept.

**Migrations**
- **0164:** `add column if not exists`; the backfill only fills `webhookToken is null`; the partial index `(tenantId, providerCallId) where not null` matches the correlation query.
- **0168:** `drop constraint if exists` + `add … not valid` (existing rows are not re-checked; the new disjunct needs `payload ? 'dispositionId'`), and a partial index.
- Both re-run safely, and neither needs an RLS change: `TelephonyCallLog` and `WebhookOutbox` already have policies, and `IntegrationSetting` has `UNIQUE ("tenantId", type)`, so rotation can't hit two rows.

**Concurrency**
- A new-row insert uses `on conflict do nothing` + a retry as an update.
- The activity claim marker prevents double activities.
- The outbox claim is atomic.

**Client bundle**
- `client-phone-bundle.test.ts` passes, and the phone-system UI imports only client-safe modules.

**Client vs server validation**
- The client checks a subset of the server's rules (provider, Plivo required fields, agent rows, panel/popup/team rules with the same messages). The server adds URL, JSON, header and phone checks and returns friendly messages.

**Guide**
- §3–§12 checked against the code (save errors, merge tokens and escaping, secret-URL behaviour, field and status defaults, the correlation order, the popup order, outcome-push conditions, retries and the default body, panel rules, the Test tab, rate-limit text). The mismatches are only those in TR-M15 and the team-panel claim in TR-M10.

## Verification run

Node v24.24.0 (`/Users/arjunh/.npm/_npx/17533ff5f2b7389f/node_modules/node/bin`).

- `npx tsc --noEmit -p . --incremental false`: **one error, outside telephony**: `src/lib/storage/s3-storage.ts(9,8): Cannot find module '@aws-sdk/client-s3'`. This comes from the storage work another agent has in progress. There are no telephony errors.
- `npx vitest run` on 35 files: `click-to-call*`, `dispositions`, `inbound-call-*`, `inbound-caller-context`, `phone-system-*`, `plivo-*`, `telephony-*`, `webhook-samples`, `no-bare-fetch` and `client-phone-bundle`. Result: **31 files / 867 tests pass. 4 files / 5 tests fail, all from the same missing `@aws-sdk/client-s3`.**
  - The chain is: `plivo.ts` imports `@/lib/storage/file-storage`, which imports `s3-storage.ts`.
  - Every failing test is on a Plivo path that imports `plivo.ts`: `click-to-call.test.ts` (2), `telephony-draft.test.ts` (1), `telephony-settings-crud.test.ts` (1) and `telephony-test-tools.test.ts` (1).
  - Re-run these after the storage dependency lands. No telephony logic failure was seen.
- Not run, per the brief: the full suite, `npm run build`, smokes, and anything touching a DB.
