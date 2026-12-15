# G5 Q4: telephony secrets write-only, with an audited Reveal (2026-12-13)

**Scope.** This covers owner decision G5 Q4: [G5_CREDENTIAL_CONTRACT.md](../G5_CREDENTIAL_CONTRACT.md) §3.6 rule 1 and §5 Q4, with the REVEAL rows from §3.5. It closes telephony review TR-M2 and the T13-UI ruling.

**State.** Implemented and unit/route-tested in the working tree only. Not committed, not deployed, no database used.

**Shared records not updated.** This agent was told not to edit PROGRESS, AGENT_HANDOFF, TRACEABILITY, NEXT_AGENT_PROMPT or the phase-a ledgers.

## What changed for the admin

- **Header values are write-only.** The click-to-call and outcome header values never leave the server: not in `GET`, not in the answer to a save, not in the Test tab.
  - The screen shows `••••••••`.
  - **Replace** lets the admin type a new value, and **Keep saved** undoes that.
  - Renaming a saved header keeps its value.
- **The webhook signing secret is no longer in the page data.** The **Signed JSON endpoint (advanced)** block shows `••••••••` and **Last changed ...**.
  - **Create secret** (when there is none) or **Rotate secret** shows the new secret once. It comes with a copy button and the note "Copy this secret now and paste it into your provider. You won't see it again here; ...".
  - **Reveal** asks first ("Reveal the webhook signing secret?"), then shows the current secret with Copy and Hide buttons.
  - A shown secret is hidden again in each of these cases: on Hide, when the block is closed, when the admin moves to another phone-system tab (visited tabs stay mounted but hidden, so the tab's `hidden` attribute is watched), and when the browser tab is hidden.
- **The signed sample never contained the secret, and that is now tested.** The samples route never read it: the curl uses `"$WEBHOOK_SECRET"`. The screen now says so under the sample.

## Kept-value protocol

The marker is `TELEPHONY_SECRET_KEPT = "********"`, defined in `src/lib/telephony-config.ts` (client-safe).

- **GET (and the answer to a save):** each saved header comes back as `{ key, value: "********", configured: true }`. A header saved empty comes back as `{ key, value: "", configured: false }`. Neither the plain value nor its ciphertext is ever in the answer.
- **POST:** each row is read as follows:
  - **Value exactly `"********"`:** keep the stored value of the header named `savedKey`, or `key` when there is no `savedKey`.
    - Matching tries the exact name first, then ignores case.
    - Each stored row is used once, so two headers with the same name keep their own values in order.
    - Rows are matched only within the same list (click-to-call or outcome).
  - **Any other value:** a newly typed value, sealed as before.
  - **Row left out:** the header is removed.
- **Never lost:** sending the `GET` answer back unchanged keeps every value (tested).
- **Refuses rather than drops.** In both cases below the save returns 400 and writes nothing:
  - A kept row with no stored value behind it throws `TELEPHONY_HEADER_KEPT_MISSING`. The message: "A saved header value is no longer there (the settings may have been changed elsewhere). Reload the page, then type that header's value again."
  - A stored value that can't be opened throws `TELEPHONY_HEADER_KEPT_UNREADABLE`. The message: "... Press Replace on that header and type its value again."
- **Never readable by a client:** the server swaps the marker for the stored value only in memory, just before it seals again (`prepareTelephonySettings`). Nothing echoes it back.
- **Preview (Test tab, unsaved draft):** the same resolver runs in `"preview"` mode. A blank value also means "keep", as before. It never throws, and an unmatched row previews as empty. The preview still shows every header value as `••••••`.
- **The screen's side** (`telephony-draft.ts`):
  - A row loaded as configured is held as `{ key, value: "********", savedKey: key }`.
  - `draftToPayload` sends kept rows as `{ key, value: "********", savedKey }` and typed rows as `{ key, value }`.
  - Even if an older server answer carried a real value, the draft stores only the marker, so the value never reaches the form and Save keeps it.
  - `validateTelephonyDraft` refuses `********` typed as the value of a new row.

## Endpoints

| Endpoint | Access | Answer |
|---|---|---|
| `GET /api/integrations/telephony` | `hasTelephonyAdminAccess`: tenant admin, platform admin, or Integrations = Full. Module gate inside `getTelephonySettingsForTenant` | `config` without `webhookSecret`/`previousWebhookSecret` values, `webhookSecretChangedAt`, `connectorApiKeyEncrypted` or the Plivo token. Adds `webhookSecret: { configured, lastChangedAt }`, `previousWebhookSecret: { configured, expiresAt }`, `previousWebhookSecretExpiresAt`, `hasConnectorApiKey`, `hasPlivoAuthToken`, and masked header rows. `Cache-Control: no-store` |
| `POST /api/integrations/telephony` | Same | Same shape as GET. `no-store`. New 400 messages for the two kept-value errors |
| `POST /api/integrations/telephony/webhook-secret/rotate` | Same, plus the module gate in `rotateTelephonyWebhookSecret` | `{ webhookSecret, hasPreviousSecret, previousWebhookSecretExpiresAt, webhookSecretChangedAt }`. The secret appears **only here**, once. Writes the existing `UPDATE` rotate row **and** a `REVEAL` row (reason `rotate`). If the REVEAL row can't be written, it answers 500 without the secret; the rotation stands and Reveal shows it later. `no-store` |
| `POST /api/integrations/telephony/webhook-secret/reveal` (**new**) | `hasTelephonyAdminAccess`, then a workspace is required, then a rate limit of **5 a minute per user** (`telephony-secret-reveal:<userId>`, 429 with Retry-After), then the TELEPHONY module (403 `MODULE_DISABLED`) | `{ webhookSecret, lastChangedAt }`. Writes the REVEAL audit row **before** answering, and never answers without it (500). 404 when no secret exists, 409 when it can't be opened. `no-store` |
| `GET /api/integrations/telephony/samples` | Unchanged | Unchanged. Tested: no secret and no ciphertext, and the curl uses `"$WEBHOOK_SECRET"` |
| `POST .../test/preview`, `POST .../test/call` | Unchanged | Unchanged. Tested: no header value, signing secret or ciphertext in either answer or in the test-call audit row, while the dialler still receives the real saved value |

`rotateTelephonyWebhookSecret` now also stores `webhookSecretChangedAt` and returns `settingId` for the audit; the route strips `settingId`. `prepareTelephonySettings` keeps `webhookSecretChangedAt` from the stored row, so a client can't set it.

## Audit rows and the `recordSecretReveal` hook

`recordTelephonySecretReveal(user, { settingId, field: "webhookSecret", reason: "reveal" | "rotate" })` is in `src/lib/server/telephony-secret-view.ts`:

- It writes the tenant AuditLog row through the existing writer: `createAuditLog(user, "REVEAL", "TELEPHONY_WEBHOOK_SECRET", settingId, null, null, { type: "TELEPHONY", field, reason })`. The row holds field names only, never the value (tested).
- It throws on failure, so callers never show the secret unaudited.
- **TODO line for the G5 core agent** (the function now exists in `src/lib/server/secret-access.ts`). `auditLog: false` is passed because the AuditLog row above is already written:

```ts
// TODO(G5 recordSecretReveal): ...
// await recordSecretReveal({ actor: user, purpose: "telephony.webhook_secret", tenantId: user.tenantId ?? null, rowId: input.settingId, field: input.field, reason: input.reason, auditLog: false });
```

Enabling it means one import and uncommenting one line. After that, the route tests need a mock for `@/lib/server/secret-access`, or a check of the SecretAccess insert.

## Crypto touch points (coordination with the G5 core agent)

`telephony-secret-view.ts` opens stored values in exactly two private adapters, both through `telephony-secrets.ts`:

- `openStoredHeaderList` uses `openClickToCallHeaders(stored, telephonyHeaderContext(field, tenantId, settingId))`.
- `openStoredWebhookSecret` uses `openStoredSecretOrNull(stored, telephonySecretContext("telephony.webhook_secret", tenantId, settingId))`.

While this task ran, the core agent changed the crypto API to take contexts, and these adapters follow the new signature. This task did not edit any seal/open/encrypt function. In `telephony-secrets.ts` the only edit was removing `telephonyConfigForAdmin`, which returned the secret and header values in clear and is replaced by `telephonyConfigForBrowser`.

`telephony-click-to-call.ts` `mergeDraftOverSaved` now calls `resolveKeptHeaders(..., { field, tenantId, mode: "preview" })` instead of opening the headers itself. It gained a `tenantId` parameter. `settingId` is not passed there (it only affects the access-log reference).

## Files changed

| File | Change |
|---|---|
| `src/lib/server/telephony-secret-view.ts` (new) | `hasTelephonyAdminAccess`, `telephonyConfigForBrowser`, `maskedHeaderRows`, `resolveKeptHeaders`, `recordTelephonySecretReveal` (with the TODO), `revealTelephonyWebhookSecret` |
| `src/app/api/integrations/telephony/webhook-secret/reveal/route.ts` (new) | The audited Reveal endpoint |
| `src/app/api/integrations/telephony/route.ts` | Uses `telephonyConfigForBrowser` and the shared `hasTelephonyAdminAccess` (the local copy was removed). Adds `no-store` and the two kept-value error messages |
| `src/app/api/integrations/telephony/webhook-secret/rotate/route.ts` | REVEAL audit (reason `rotate`), strips `settingId`, `no-store`, never shows the secret unaudited |
| `src/lib/server/telephony-webhook.ts` | Rotation stores and returns `webhookSecretChangedAt`, and returns `settingId` (two lines, outside the seal calls) |
| `src/lib/server/telephony-settings.ts` | Header lists go through `resolveKeptHeaders` before sealing. Preserves `webhookSecretChangedAt` |
| `src/lib/server/telephony-click-to-call.ts` | `mergeDraftOverSaved` uses `resolveKeptHeaders` in preview mode |
| `src/lib/server/telephony-secrets.ts` | `telephonyConfigForAdmin` removed (the only edit allowed there) |
| `src/lib/telephony-config.ts` | `TELEPHONY_SECRET_KEPT`, `TelephonyHeaderRow` |
| `src/app/dashboard/settings/integrations/phone-system/telephony-draft.ts` | `HeaderRow` gains `savedKey`. Draft fields `hasWebhookSecret`, `webhookSecretChangedAt`, `hasPreviousWebhookSecret` replace `webhookSecret`/`previousWebhookSecret`. Adds `headersPayload` and the marker check in validation |
| `.../phone-system/custom-connector-helpers.ts` | `isHeaderKept`, `maskedHeaderValue`, `restoreHeaderValue` and `canRestoreHeader` work from the marker and `savedKey` (no baseline) |
| `.../phone-system/headers-editor.tsx`, `request-fields.tsx`, `custom-request-editor.tsx` | The `baseline` prop is removed. The show toggle is always offered for typed values (no saved value can be in the box) |
| `.../phone-system/call-updates-tab.tsx` | New `SigningSecret` block: one-time display, Reveal, hide on leave, Create/Rotate, Last changed. The samples no longer reload on a secret change |
| `src/app/dashboard/settings/integrations/use-integrations-settings.tsx` | `handleRotateTelephonySecret` returns the new secret to the tab (it is not stored in the draft or the hook), has create/rotate wording, and updates the flags. New `handleRevealTelephonySecret`. `showTelephonySecret` state removed |
| `docs/TELEPHONY_CUSTOM_CONNECTOR.md` | §3: Headers row, plus the new "Saved header values are write-only" subsection covering the API protocol. §4: Keeping the key out of sight. §5: new "Seeing the signing secret" subsection. §6: the signed sample note. §7: Headers row. §10: preview and test-call wording. §12: two troubleshooting rows |
| `tests/telephony-secret-view.test.ts` (new) | 21 tests: browser view, resolver, GET leak check, round trips, rotate, reveal (admin, Integrations = Full, rep, module, rate limit, audit failure, 404/409) |
| `tests/telephony-test-tools.test.ts` | +3 tests: preview with kept markers, test call, samples. No leak in any of them |
| `tests/phone-system-call-updates.test.ts` | Header and signed-block UI tests rewritten for the marker protocol. New: Create vs Reveal, no secret or marker in the markup, rename keeps value, marker refused as a typed value |
| `tests/telephony-draft.test.ts`, `tests/telephony-secrets.test.ts` | Adjusted to the new shapes. The `telephonyConfigForAdmin` cases moved to the new test file |

## Verification (13 Dec 2026, Node 24, no database)

The G5 core agent was changing the crypto API (`sealSecret` and friends now take a context) in the same tree during this run. Every failure below comes from a test or script that still calls the old one-argument API. None comes from this change.

- **`npx tsc --noEmit`:** exit 2, 185 errors, all `TS2554 Expected 2 arguments` from the core agent's in-progress crypto change.
  - Telephony-related errors are only in pre-existing test lines that call `sealSecret` / `readStoredSecret` / `sealTelephonySecrets` without a context: `tests/telephony-secrets.test.ts`, `telephony-webhook.test.ts`, `telephony-test-tools.test.ts` lines 59/76/86, `telephony-settings-crud.test.ts:43` and `telephony-disposition-push.test.ts:27`.
  - There are **no errors in any `src/` file this task changed**, and none in `tests/telephony-secret-view.test.ts` or `tests/phone-system-call-updates.test.ts`.
- **eslint on every changed file:** clean.
- **`npm run lint:crm`** (`eslint src tests scripts`): clean.
- **Telephony, phone-system and click-to-call tests** (`tests/telephony-*.test.ts tests/phone-system-*.test.ts tests/click-to-call*.test.ts`): 30 files; 23 passed, 7 failed; 410 tests passed, 18 failed.
  - All 18 failures throw `SECRET_PURPOSE_UNREGISTERED` from old-API `sealSecret(x)` calls in test fixtures: `telephony-secrets` 5, `telephony-webhook` 3, `telephony-test-tools` 3 (the pre-existing preview tests), `telephony-settings-crud` 1, `click-to-call` 4 and `click-to-call-custom` 2. `telephony-disposition-push` fails to load at line 27 for the same reason.
- **New and changed tests from this task, all passing:**
  - `telephony-secret-view` 21/21;
  - the 3 new "no test-tool answer carries a header value or the signing secret (G5 Q4)" tests;
  - `phone-system-call-updates` (all);
  - `telephony-draft` (all).
- **Full `npx vitest run`:** 378 files, 352 passed and 26 failed; 4655 tests, 4573 passed and 82 failed.
  - Every failing file is on the core agent's crypto migration list: `secret-*`, `*-secrets-at-rest`, `api-keys*`, `marketplace*`, `mfa*`, `webhook-*`, `inbound-webhook*`, `communications-provider-webhook`, `ai-assistant`, plus the telephony and click-to-call fixtures above.
  - **Re-run after the core agent finishes** updating those fixtures.

## Not done or out of scope

- **The SecretAccess REVEAL row is not written yet.** The TODO above covers it.
- **The call-update URL and the routing lookup URL** still carry their token in `GET` (`callUpdateUrl`, `routingLookupUrl`) and in the samples. That is a URL credential the admin has to copy, and it is not part of Q4.
- **No "credentialVersion" field.** It arrives with `comm_connections`, per the contract.
- **Rate limit without Redis.** `checkRateLimit` is the shared limiter. Without Redis it allows every request, as for the test-call limit.
- **No browser check was run.** No dev server was used.

## Owner browser checks to add

Run these on Settings > Integrations > Phone system with the Custom connector.

1. **Header values.** Open the click-to-call Headers. Saved values show `••••••••` and DevTools > Network > `/api/integrations/telephony` shows `"value":"********","configured":true`, never the real value. Save without touching them, then place a test call: the dialler still receives the real header.
2. **Replace, Keep saved and rename.** Replace a header, type a value, then press Keep saved and save: the old value is kept. Rename a saved header and save: the renamed header still sends the old value (check with a test call or the dialler log).
3. **Create or rotate the signing secret.** In Call updates > Signed JSON endpoint (advanced), press Rotate secret (or Create secret) and confirm. The secret appears once with Copy and the "won't see it again" note. Close the block, or switch to the Test tab and back: it is gone and the box shows `••••••••`. Reload: it is not in the network response.
4. **Reveal.** Press Reveal and confirm. The secret shows. Check Audit for a `REVEAL` row (`TELEPHONY_WEBHOOK_SECRET`, field `webhookSecret`, reason `reveal`) without the value. Rotate and check for a REVEAL row with reason `rotate` next to the `UPDATE` row.
5. **Reveal rate limit.** Press Reveal 6 times within a minute: the 6th says "Too many reveals" (needs Redis).
6. **Reveal access.** As a user whose role has Integrations below Full, `POST /api/integrations/telephony/webhook-secret/reveal` answers 403.
7. **Signed sample.** The signed sample's curl contains `$WEBHOOK_SECRET`, not the secret.

## Review fix round (13 Dec 2026)

This round fixes the telephony findings of the independent G5 security review, under the same rules as before: no git writes, no database, no new dependencies.

### Since the first round (done by the coordinator)

`recordTelephonySecretReveal` now calls `recordSecretReveal(..., auditLog: false)`, so every signing-secret REVEAL also writes the SecretAccess row. `tests/telephony-secret-view.test.ts` mocks `@/lib/server/secret-access`.

### IMPORTANT 4: kept secrets could be sent to a server the admin chose

**The problem.** An Integrations = Full user could point `clickToCallUrl` (or `callDispositionUrl`) at their own server, keep the headers as `********` and keep the connector key, then press Test call. The stored values would be sent to them.

**The fix.**
- **New helpers** in `telephony-secret-view.ts`:
  - `requestDestination(url)` gives scheme, host and port. With a merge field or user info in the host, the raw text is compared instead.
  - `keptSecretGuard(stored, next)` gives `{ clickToCallHeaders, callDispositionHeaders, connectorApiKey }`, where `true` means the value may not be kept.
- **Header values.** `resolveKeptHeaders` takes `destinationChanged`.
  - **On save**, a kept `********` row is refused with `TELEPHONY_HEADER_KEPT_DESTINATION_CHANGED`: "The request now goes to a different server, so saved header values can't be kept. Press Replace on each saved header and type its value again." The stored value is not even opened.
  - **In preview**, kept rows (the marker, or blank) resolve to empty.
- **The connector key** is shared by both requests. A kept key is refused (`TELEPHONY_CONNECTOR_KEY_KEPT_DESTINATION_CHANGED`, "... Type the API key again.") when a request whose server changed uses `{{connector.apiKey}}` in its URL, fields or headers. A key typed in the same save is accepted.
- **Same server, another path is still allowed.** So is a moved request that doesn't use the key: the stored key is kept.
- **Where it applies:**
  - **Save:** `prepareTelephonySettings` (`telephony-settings.ts`).
  - **Preview:** `previewClickToCallRequest` and `mergeDraftOverSaved` (`telephony-click-to-call.ts`). The preview drops stored headers and the stored key for a moved request, including when the draft leaves the header list out.
- **Messages.**
  - The preview adds warnings from `keptSecretPreviewWarnings`.
  - The messages live in one place, `TELEPHONY_KEPT_SECRET_MESSAGES`, used by the settings route and by `telephony-setting-errors.ts` for the preview.
- **Changed behaviour in old tests:**
  - A preview of a draft that sends `{{connector.apiKey}}` to a new server now warns. This updated `tests/telephony-test-tools.test.ts`, "previews the draft...".
  - A stored config without a `clickToCallUrl` counts as "no destination", so its kept key is not used for a new one. The fixture in "uses the saved API key..." now saves a URL on the same server.

### IMPORTANT 7: the call-update and routing token was a plaintext credential

- **Registry.** New purpose `telephony.call_update_token` in `secret-locations.ts`, the only edit to that file this round besides the MINOR items:
  - entry: location `telephony`, table `IntegrationSetting`, column `webhookToken`, shape `scalar`, `where type = 'TELEPHONY'`, reveal `audited`;
  - **Rewrap fit:** the rewrap job is registry-driven. It seals a plain scalar (`ValueWork.scalar`: not `isEncryptedSecret`, so it calls `encryptSecretAtRest`), skips null, and does a compare-and-swap on the column. Existing plaintext tokens are therefore covered by the next rewrap run.
  - **Readers before the rewrap:** `readStoredSecret` returns plain text unchanged, so old tokens keep working.
- **Sealing** (`telephony-call-update-token.ts`, rewritten):
  - `ensureCallUpdateToken` and `rotateCallUpdateTokenForTenant` store `sealSecret(token, telephony.call_update_token context)`.
  - The rotation now selects the row's id first, then updates by id.
  - New helpers: `openCallUpdateToken`, `secretTelephonyUrls` (server-side real URLs), `maskedTelephonyUrls` (browser), `revealCallUpdateUrlsForTenant` and `recordCallUpdateUrlReveal`. The last calls `recordSecretReveal` with field `webhookToken`, which writes both the SecretAccess row and the tenant AuditLog row.
- **Checking the URL.** `authorizeSecretTelephonyUrl` (`telephony-call-updates.ts`, shared by call updates and the T19 routing lookup) opens the stored token for the row's tenant and compares it with `timingSafeEqual`, keeping the same equal-length check.
  - **Lookup by id only:** the row is still found by setting id. Nothing queries `webhookToken` by value (checked: settings and disposition read it by tenant, the authorizer by id; migration 0158's token index is on `CommunicationProviderConfig`, another table), so no index is needed.
- **The browser** gets `callUpdateUrl` and `routingLookupUrl` ending in `/********`, plus `callUpdateToken: { configured }`. This covers both GET and the answer to a save, through `maskedTelephonyUrls` in `route.ts`.
- **Endpoints:**
  - `POST /api/integrations/telephony/call-update-token/reveal` (**new**): admin access rule, workspace required, 5 a minute (`telephony-url-reveal:<user>`), Telephony module required, a REVEAL row (reason `reveal`) before answering, `no-store`. Errors: 404 when no token exists, 409 when it can't be read, 500 without the URLs if the audit row fails.
  - `POST .../call-update-token/rotate`: shows the new URLs once, with a REVEAL row (reason `rotate`). The URLs are never shown unaudited: if that row fails, it answers 500 and the rotation stands. 5 a minute (`telephony-url-rotate:<user>`). `settingId` is stripped from the answer. `no-store`. Its local copy of the admin check was replaced by `hasTelephonyAdminAccess`.
- **Server-side uses** still get the real URL:
  - `{{callbackUrl}}` in click-to-call (`prepareCall`) and in the outcome push (`telephony-disposition-push.ts`) uses `secretTelephonyUrls`.
  - The token is added to `maskSecretTokens` for the admin's preview and test-call results, so it appears there as `••••••`.
  - The outcome preview already used sample tokens.
- **Samples:** the browser sees them, so the secret-URL samples use `.../u/<setting id>/YOUR_TOKEN` (`CALL_UPDATE_TOKEN_PLACEHOLDER`).
- **Screen** (`call-updates-tab.tsx`): a new `PrivateUrls` block shows both URLs masked, with Reveal (asks first).
  - When shown, each URL has Copy and Hide buttons.
  - **Get a new URL** shows the new URLs once, with a "won't see them again" note.
  - The shown URLs hide on leave, using the same rule as the signing secret, now one shared `useHideOnLeave` hook.
  - **Hook changes:** `handleRotateCallUpdateUrl` returns the URLs instead of storing them in the draft, and there is a new `handleRevealCallUpdateUrls`. The Samples help text explains `YOUR_TOKEN`.
- **Smoke script:** `scripts/telephony-custom-connector-smoke.ts` now checks the stored token is not 64-hex plain text, and opens it with `openCallUpdateToken`. **Not run here; it needs a database.**
- **Docs:** the guide is updated in §3 (write-only list and destination rule), §4, §5 (secret URL with Reveal and show-once; routing lookup), §5 signing-secret rotation limit, §6 (samples placeholder) and §12.

### MINOR items

- **Registry (I own it):**
  - `comm_provider.webhook_token` and `inbound_webhook.secret` are now `reveal: "audited"`.
  - `webhook_subscription.secret` gains `platformWhenNull: true`. **Readers checked:** `crm.ts` seals with `webhookSecretContext(user.tenantId, id)`, so a null tenant means platform scope, and `webhook-outbox.ts` opens with the outbox row's `tenantId`, so both sides use the same scope. Without the flag, the rewrap would report those rows as `SECRET_SCOPE_MISSING`.
  - Registry test added.
- **M4, chosen approach: re-seal plus overlay, no compare-and-swap.**
  - `carryStoredSecret(value, ctx)` re-seals a carried value (Plivo token, connector key, signing secrets) unless it is already sealed for the current write. Legacy plain text gets sealed. A value that can't be opened is kept exactly as it is: never blanked, never double-wrapped.
  - The save's UPDATE also overlays the four signing-secret fields from the row **as it is at write time**: `config = $1::jsonb || jsonb_strip_nulls(jsonb_build_object('webhookSecret', config->'webhookSecret', ...))`. A rotation or rewrap that lands during a save is therefore kept. This also fixes the older lost-rotation race, which is tested with a real interleaving in the DB mock.
  - The signing-secret rotation now writes only its own four fields (`config = coalesce(config,'{}') || $1::jsonb`), so it no longer copies the row's other ciphertexts.
  - **Why not a compare-and-swap:** it would make a normal save fail and retry whenever the rewrap touched the row. Re-seal plus overlay gives the same "never write v1 back" guarantee without retries.
  - **Behaviour change:** a save now seals a legacy plain-text signing secret, Plivo token or connector key it carries. `tests/telephony-settings-crud.test.ts` and `telephony-settings-validation.test.ts` were updated to open the value instead of comparing ciphertext.
- **Preview masking:** `maskSecretTokens` (`telephony-request.ts`) now hides every form the request builder writes:
  - raw, `encodeURIComponent`, `URLSearchParams` (space as `+`, and `! ' ( ) ~` percent-encoded) and JSON-escaped;
  - with control characters stripped, and through `encodeURI`;
  - what `new URL()` makes of it in the query and path (`'` becomes `%27`);
  - URL-encoded copies JSON-escaped, and JSON-escaped copies URL-encoded.

  Forms shorter than `min(len, 4)` are dropped, so a key cut short at `#` can't mask unrelated text. Tested with a key containing `! ' ( ) ~`, a space, `"` and `\` across query, form and JSON requests.
- **Rate limits:** `webhook-secret/rotate` (`telephony-secret-rotate:<user>`) and `call-update-token/rotate` (`telephony-url-rotate:<user>`) allow 5 a minute per user (429 with Retry-After). The screen says "Too many rotations / new URLs".

### Results (Node 24, no database)

- **`npx tsc --noEmit`:** exit 0, no errors.
- **`npm run lint:crm`** (now `eslint src tests scripts apps/communications packages/communication-contracts`): clean. eslint on the changed files is clean too.
- **Telephony, phone-system, click-to-call and registry tests** (`tests/telephony-*.test.ts tests/phone-system-*.test.ts tests/click-to-call*.test.ts tests/secret-locations-registry.test.ts`): 31 files, **478/478 passed**.
- **`tests/telephony-secret-view.test.ts`:** 37 tests, 16 new this round:
  - destination rules: unit, save refusals, path-only change, retyped key, preview mode;
  - the token: GET and save masked, samples placeholder, rotate once with audit, rotate never unaudited, rotate 429 and rep 403;
  - Reveal: legacy and sealed tokens, and 403/403/429/500/409/404;
  - M4: carry, the real race interleaving, the rotation partial write;
  - signing-secret rotate 429.
- **Other new tests this round:** sealed-token acceptance and refusal in `telephony-call-update-route.test.ts` and `telephony-inbound-routing.test.ts`; masking forms in `telephony-request.test.ts`; the preview destination rule in `telephony-test-tools.test.ts`; the registry in `secret-locations-registry.test.ts`.
- **Full `npx vitest run`:** **407 files, 5056/5056 passed.**

### Not done or notes

- **No browser check and no smoke run** (both need a database or a dev server).
- **Cross-workspace protection for the token needs v2.** Tests run with `SECRET_WRITE_FORMAT=v1`, which has no AAD, so the test that a token sealed for another workspace is refused was not kept. That protection exists only once writers emit v2.
- **`{{callbackUrl}}` can still go to a changed destination** after a test call. It carries the call-update token, but that token is revealable (audited) to the same users, so this is an audit bypass rather than a privilege gain. It was left as it is, so a dialler change doesn't break callbacks. The reviewer did not ask for it; the owner can decide whether to apply the same rule.

### Owner browser checks to add

1. **Masked URLs.** Call updates tab: both URLs end in `********` and DevTools shows no token in `GET /api/integrations/telephony`. **Reveal** asks first, then shows both URLs with Copy. Switching tabs hides them. The audit log has a `REVEAL` row for `credref:telephony:<setting id>` (field `webhookToken`, reason `reveal`).
2. **Get a new URL.** The new URLs are shown once with the note. The old URL now answers 404, and the new one works from the dialler.
3. **Samples.** The samples show `YOUR_TOKEN`. Revealing the URL and replacing `YOUR_TOKEN` gives a working curl.
4. **Destination rule.** Change the click-to-call Request URL to another host without retyping the headers, then save: it is refused with the "different server" message. Retype the headers (and the API key if the URL uses `{{connector.apiKey}}`), and it saves. Changing only the path saves without retyping.
5. **Preview after a server change.** Preview with a changed host shows the two warnings, and `{{connector.apiKey}}` previews as empty.
6. **Rotation limits.** Rotate the signing secret or the URL 6 times in a minute: the 6th answers 429 (needs Redis).
7. **Existing tokens.** On a database with old tokens, before the rewrap, the existing dialler URL still works. After `scripts/secrets-rewrap.ts`, `"webhookToken"` is sealed and the URL still works.
