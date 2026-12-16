# Piece 1: External push, endpoint URL masked and sealed (2026-12-16)

Status: implemented and tested locally. Not deployed. No git commands run, no `npm install`, no production, AWS or dev database touched.

## What was wrong
- Settings › Integrations › External push showed the full endpoint URL, including LeadSquared's `xapikey=...`, to anyone who could open the page. The URL also ran off the card because it didn't wrap.
- The same raw URL reached other places: the "Push to…" dry-run preview (`url`), the stored push history (`ExternalPushAttempt.requestPayload.url`), and the attempts API. The attempts API isn't gated by the integrations permission, so anyone who can view the lead could read the key from it.
- The banner still said secrets were stored in plaintext. That stopped being true with G5.
- A bug found along the way: saving an edit sent `secretConfig: {}`, and the server stored that as `{}`. Every edit wiped the saved API key, bearer token or basic-auth password, even though the form said "leave blank to keep the saved value".

## Storage decision
**Same column, sealed scalar, new registry entry. No migration.**
- New purpose `external_integration.endpoint_url`, registered in `secret-locations.ts` as `{ location: "external_integration", table: "ExternalIntegration", columns: ["endpointUrl"], shape: scalar, reveal: "never" }`. The column is `text not null`, so it can hold the sealed string as it is.
- Because the entry is in the registry, the rewrap job (`secret-rewrap.ts`), the key-check sampling (`secret-key-check.ts`) and the registry tests all pick it up automatically. The AAD is the workspace plus purpose, the same as every other G5 value.
- Legacy plain rows: `readStoredSecret` still reads a plain URL (until `SECRET_REJECT_PLAINTEXT=true`). Such a row is sealed by its next save that sets a URL, or by the rewrap job, which seals plain scalars. This is the same convention every other scalar location follows.
- Why not inside `secretConfig`: moving the URL into the bag would need a data move for existing rows, and the rewrap would never move a URL out of the column. It would also leave a dummy value in a `not null` column. The scalar entry gets legacy rows sealed by the existing rewrap with no new code.
- Cost: list and get open each row's URL in order to mask it. That records a hourly use count in `SecretAccess`, the same way provider lists open bags today. A URL that can't be opened gives `endpointUrl: ""` with `endpointUrlUnreadable: true`. It doesn't throw.

## What changed (files)
- `src/lib/url-masking.ts` (new): a pure, client-safe `maskSensitiveUrl()`. It masks the value of these query and fragment parameters: key, apikey, api_key, xapikey, x-api-key, token, access_token, auth, authorization, secret, client_secret, password, pwd, signature, sig, hash. Matching ignores case, `-` and `_`, and percent-encoded names. It also masks userinfo (`https://••••@host`). It works on the text as typed, with no re-encoding, so it is idempotent and also handles input that isn't a valid URL. Also exports `containsUrlMask()`.
- `src/lib/server/secret-locations.ts`: the new purpose and location described above.
- `src/lib/repositories/external-integrations-postgres.ts`:
  - create checks the URL (required, http or https, not a masked URL) and stores it sealed.
  - list, get, create and update return a public row with the URL opened and masked.
  - update follows the kept-value rules for the URL. Absent, blank or `********` keeps the stored URL. The masked URL sent back unchanged also keeps it. An edited masked URL is refused with `ENDPOINT_URL_MASKED`. A typed URL is sealed and gets a `CREDENTIAL_CHANGED` audit row that records the field name only.
  - `secretConfig` now uses `mergeSecretBag` with `emptyMeans: "keep"`. This fixes the wipe-on-edit bug, and the audit row now lists only the keys that actually changed.
  - The push opens the sealed URL server side and sends the real URL. The preview and the stored attempt snapshot get the masked URL (auth secrets are still `[REDACTED]`).
  - `listExternalPushAttemptsForRecord` masks `requestPayload.url` when it reads history saved before this change.
- Routes:
  - `api/settings/integrations/external/route.ts` and `.../[id]/route.ts` return 400 with a readable message for `ENDPOINT_URL_*` errors. The PATCH route also does this for `SecretBagKeptError`.
  - `api/external-integrations/[id]/push/route.ts`: a URL or credentials that can't be opened now return a clear 400 instead of a 500.
- UI:
  - `section-external-push.tsx`:
    - The banner now reads "Keys and tokens are stored encrypted and never shown in full after saving. Sensitive parts of the endpoint URL (such as an API key in its query string) are masked."
    - The list card shows the masked URL with `break-all`, `min-w-0` and `flex-1`. The buttons sit in a `shrink-0` group, so nothing overflows horizontally.
    - In the edit form the field is labelled "New Endpoint URL". It starts blank, with the placeholder "Leave blank to keep the saved URL", and shows "Saved: <masked URL>" underneath, or a warning when the saved URL can't be read.
  - `use-integrations-settings.tsx`: editing never puts the URL into the draft. The URL is required only when creating, and a blank URL is left out of the PATCH.
  - `integrations-shared.tsx`: `FieldInput` gains optional `placeholder` and `hint` props, with `aria-describedby` and `min-w-0`. `ExternalIntegration` gains `endpointUrlUnreadable?`.
  - `src/components/integrations/external-push-dialog.tsx`: one class added (`break-all`) so the preview URL wraps. This shared dialog is used from the detail pages but isn't one of piece 2's files.
- `scripts/secrets-at-rest-smoke.ts`: the expected rewrap counts now include `"external_integration.endpoint_url": 1`, and there is a new check that the smoke integration's URL is sealed and reads back.

## Tests run (Node 24.24.0)
- `npx vitest run tests/url-masking.test.ts`: 9 passed.
- `npx vitest run tests/external-integrations-endpoint-url.test.ts`: 15 passed. It covers:
  - sealed create;
  - masked list and get for sealed and legacy plain rows;
  - an unreadable URL is flagged;
  - kept-value rules for blank, absent, `********` and the masked round trip, and refusal of an edited masked URL;
  - a typed URL is sealed and audited by name only;
  - `secretConfig` keep and merge;
  - the push sends the real URL for both sealed and legacy rows, and stores only the masked one;
  - the preview is masked and the `API_KEY_QUERY` key stays redacted;
  - old history is masked on read;
  - GET, POST and PATCH on the settings routes and the attempts route never contain the raw key, and bad URLs get a 400.
- Related suites: 62 files, 1132 tests passed. These were every test file that mentions external-integrations, ExternalIntegration, secret-encryption, secret-rewrap, the key check, the registry or the settings integrations, including `provider-secrets-at-rest`, `secret-locations-registry` (with the export guard), `secret-key-check`, `keyring-scripts`, `outbound-call-sites` and `no-bare-fetch`.
- Disposable PostgreSQL 16 cluster: `/opt/homebrew/opt/postgresql@16/bin`, 127.0.0.1:55907, generated scram passwords, `unix_socket_directories=''`. It was migrated from `db-bootstrap/base-schema.sql` plus all 204 migrations, and run with generated `JWT_SECRET` and `MARKETPLACE_SECRET_ENCRYPTION_KEY`. It was stopped and deleted afterwards (port free, data folder and password files removed).
  - `npx tsx scripts/secrets-at-rest-smoke.ts`: 42 checks passed (v1 and v2 rewrap, including the new endpoint URL count and read-back).
  - A scratch real-DB script (in the scratchpad, not in the repo) checked:
    - a legacy plain row is listed masked;
    - create stores the URL sealed with no key in the column;
    - an update with a blank URL and blank bearer token keeps the URL byte for byte;
    - the preview is masked;
    - a v2 rewrap scoped to `external_integration.endpoint_url` sealed the legacy row (rewrapped = 1), and both rows still list masked.
- `npx eslint` on all changed files: clean.
- `npx tsc --noEmit -p tsconfig.json`: passed after the server and UI changes. Later runs fail only on parse errors in other agents' in-progress files (`src/lib/communication-templates/composer-doc.ts`, `src/lib/server/manual-email-templates.ts`), which are not mine. A scoped `tsc` over every file I changed or added, plus everything they import, passed (temporary tsconfig, removed afterwards).
- `npm run -s lint:crm`: the only errors are the same parse errors in those other agents' files (plus `src/lib/communication-html/composer-email.ts`). Nothing in piece 1's files.

## Not done / risks
- **Existing rows stay plaintext at rest until sealed.** After deploy, run the rewrap from the SECRET_KEYS runbook (dry run, then real run, then a final dry run). It now seals `ExternalIntegration.endpointUrl`. Until then, existing URLs are masked on screen but still plain in the database. Do not set `SECRET_REJECT_PLAINTEXT=true` before that rewrap: legacy plain URLs would become unreadable, and pushes would return the new 400.
- **Old push history still holds raw URLs in the database.** `ExternalPushAttempt.requestPayload.url` rows written before this change still contain the raw URL. They are masked on every read path I found (the attempts API), but they are stored in clear. A one-off cleanup (rewriting `requestPayload.url` through `maskSensitiveUrl`) was not written. That's a decision for the owner.
- **Masking is by parameter name.** A secret under an unlisted name (say `?code=...`) is still shown, although it is now sealed at rest. The list is in `SENSITIVE_URL_PARAMS` if more names are wanted.
- **Not checked in a browser.** The UI was not run in a browser or screenshotted. The layout change is class-only (`break-all`, `min-w-0`, `flex-1`, `shrink-0`).
- **Native harness not run.** `scripts/lib/secret-keyring-check.ts` (the native keyring harness) wasn't run. Its plain `endpointUrl` seed rows will now also be counted and rewrapped. Its assertions are `>=` counts and dry/real equality, so it should still pass.
- No migration was needed. The next free number is still 0206.
