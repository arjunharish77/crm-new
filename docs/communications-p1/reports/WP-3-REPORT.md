# WP-3 report: the signed internal API (P1-1.6, and the rest of P1-1.7)

**Date:** 13 December 2026. **State:** implemented locally and tested locally. Not reviewed, committed, deployed or integration-tested in Docker.
- The nonce uniqueness proof ran on a disposable PostgreSQL 16.14 cluster (port 55438, loopback only, SCRAM). The cluster was removed afterwards.
- Nothing was done on the VPS or in AWS. No dependency was installed, no git write was made and no migration was added (`CommServiceNonce` is in 0172).
- Everything is **dark**. `COMM_INTERNAL_API_ENABLED` is unset by default, so every `/api/internal/communications/*` route answers 404 even when the request carries a valid signature. The CRM key file is opt-in, like the other secret files (`/dev/null` when unset).

## 1. Files

### New (P1 only)
| Path | What |
|---|---|
| `src/lib/server/comm-internal-route.ts` | The wrapper: `commInternalRoute(request, schema, handler)` |
| `src/lib/server/comm-internal-keys.ts` | The CRM's copy of the signing keys, read from a file (`COMM_SIGNING_KEYS_FILE`) |
| `src/lib/server/comm-internal-nonce.ts` | `rememberCommNonce` (durable insert) and `purgeExpiredCommNonces(limit)` (bounded) |
| `src/app/api/internal/communications/ping/route.ts` | Signed `POST` returning `{ ok, version, contractVersion, serverTime }` |
| `packages/communication-contracts/src/internal-api.ts` | Path prefix, the 256 KiB body limit, the stable error codes, and `parseCommSigningKeys` (one parser for the key-file shape) |
| `apps/communications/src/crm-client/{client,ping,index}.ts` | The sender's signed client and its `crm_ping` readiness check |
| `deploy/vps/scripts/deploy-communications.sh` | Deploys only the communications containers |
| `scripts/comm-internal-nonce-smoke.ts` | PG16 proof of uniqueness under concurrency. The CI smoke loop (`scripts/*-smoke.ts`) runs it on the migrated database |
| `tests/comm-internal-route.test.ts` (18), `comm-internal-keys.test.ts` (7), `comm-internal-nonce.test.ts` (4), `comm-internal-roundtrip.test.ts` (5), `comm-internal-compose.test.ts` (4), `deploy-communications-script.test.ts` (12), `communications-service/crm-client.test.ts` (6) | Tests |
| This report | |

### P1 files from earlier WPs, edited here (untracked, no P0 content)
- `packages/communication-contracts/src/envelopes.ts`: `PingResponse` is now `{ ok: true, version, contractVersion, serverTime }`. Nothing else used it.
- `packages/communication-contracts/src/index.ts`: also exports `internal-api`.
- `apps/communications/src/service.ts`: three small hunks:
  - imports the client;
  - adds an optional `crmFetch` dependency;
  - adds the `crm_ping` readiness check for the sender only.
- `tests/communication-contracts.test.ts`: the `PingResponse` shape.
- `tests/communications-service/service.test.ts`: injects a stand-in for the CRM. The sender's codes now include `crm_ping`. Events has no `crm_ping`.
- `tests/communications-service/compose-config.test.ts`: web is now expected on `comm-net`, and only web and the sender may be on it.

### Shared files with uncommitted P0 changes, edited here (commit after P0)
Each hunk is marked "Communications P1 (WP-3)".

| File | Change |
|---|---|
| `deploy/vps/docker-compose.yml` | web: joins `comm-net`, gets secret `crm_comm_signing_keys` and `COMM_SIGNING_KEYS_FILE: ${CRM_COMM_SIGNING_KEYS_HOST_FILE:+/run/secrets/crm_comm_signing_keys}`. The top-level secret `crm_comm_signing_keys` is now active (`${CRM_COMM_SIGNING_KEYS_HOST_FILE:-/dev/null}`). Comments updated. The worker is unchanged |
| `deploy/vps/.env.example` | Commented: `COMM_INTERNAL_API_ENABLED`, `CRM_COMM_SIGNING_KEYS_HOST_FILE`, `COMM_SIGNING_KEYS_FILE` |
| `.env.example` | Commented: `COMM_INTERNAL_API_ENABLED`, `COMM_SIGNING_KEYS_FILE` |
| `deploy/vps/README.md` | One paragraph and two commands in the Communications section |

Not touched: `job-registry.ts` and `scripts/worker.ts` (see §4), migrations, the other agents' folders (`ses/`, `events/`, `dispatch/`, `limits/`, `provisioning/`, `comm-domains*`, `comm-intents*`, `comm-claims*`, `comm-outcomes*`, `comm-projection*`, `comm-suppression*`, `secret-locations.ts`), G5/telephony/inbound files, `apps/unnatividya`, and the shared records (HANDOFF, LEDGER, TRACEABILITY).

## 2. The wrapper contract

```ts
commInternalRoute<T>(request, schema: z.ZodType<T>, handler: (body: T, ctx: { requestId, keyId, path }) => Promise<Response | object>)
```

The wrapper runs these checks in order. The first one that fails decides the reply.

1. **Flag.** `COMM_INTERNAL_API_ENABLED` must be `true` (case-insensitive), or the reply is 404. Nothing is logged, because "off" is the normal state.
2. **Audience by path.** The path must start with `/api/internal/communications/` and be at most 200 characters. The method must be `POST`. There must be no query string, because a query string would not be signed. The fixed audience `crm-internal-comm` is also part of the signed string.
3. **Keys.** The CRM key file must be usable (§3).
4. **Body.** At most 256 KiB, checked against `Content-Length` first and again while streaming. The body must be valid UTF-8.
5. **`verifyCommRequest`** (contracts package, unchanged):
   - the key id must be the current key or the previous key;
   - the timestamp may be at most 60 s off;
   - the HMAC-SHA256 is computed over `audience.t.n.METHOD.path.sha256(body)` and compared with `timingSafeEqual`;
   - **only then** is the nonce inserted into `CommServiceNonce`.
6. **JSON.** A body that isn't JSON gets 400 `INVALID_REQUEST`. A `contractVersion` other than 1 gets 400 `CONTRACT_VERSION_UNSUPPORTED` (`supported: 1`). A strict-schema failure gets 400 `INVALID_REQUEST` with at most 5 issues as `{path, code}`. Received values are never echoed.
7. **Handler.** A plain object is returned as JSON with 200. A `Response` is passed through. A thrown error gives 500 `INTERNAL_ERROR`.

**Replies:**
- Every refusal in steps 1–5 gets the identical reply `404 {"error":"NOT_FOUND","requestId":…}`, so an unauthenticated caller learns nothing.
- If the nonce store fails, the reply is `503 NONCE_STORE_UNAVAILABLE` (fail closed). The store is only reached with a valid signature, so this reply tells nothing to anyone else.
- Every reply has `Cache-Control: no-store` and `x-request-id`. The id is the caller's own if it is well-formed (the proxy already handles this), otherwise a UUID.

**Logs.** Logging goes through `logEvent`, which uses the shared redactor:
- `comm_internal.refused` with `{requestId, route, reason}`. The reason is one of MISSING, MALFORMED, UNKNOWN_KEY, STALE, BAD_SIGNATURE, REPLAYED, NOT_CONFIGURED, KEYS_FILE_*, WRONG_PATH, QUERY_NOT_ALLOWED, METHOD_NOT_ALLOWED, BODY_TOO_LARGE or BODY_NOT_UTF8.
- `comm_internal.previous_key_used` with the key id only.
- `comm_internal.invalid_request`, `comm_internal.nonce_store_failed` and `comm_internal.handler_failed`.
- No log line ever contains the header, signature, nonce, body or a key. A test proves this.

**Adding a route (for WP-5).** Create `src/app/api/internal/communications/<operation>/route.ts`:

```ts
import { ClaimRequest } from "@comm/contracts/envelopes";
import { commInternalRoute } from "@/lib/server/comm-internal-route";
export async function POST(request: Request) {
  return commInternalRoute(request, ClaimRequest, async (body, { requestId }) => ({ contractVersion: 1, claims: [] }));
}
```

- The service side calls `createCrmClient({ baseUrl, keys }).call("<operation>", body, ClaimResponse)`.
- Operation names are lowercase segments matching `[a-z0-9-]`, up to 4 deep (`claim`, `payload`, `outcome`, ...).
- Tenant and actor always come from the claimed row. The handler receives no tenant from the signature.
- To test a route, `vi.mock("@/lib/server/comm-internal-nonce")` as in `tests/comm-internal-roundtrip.test.ts`. To test the wrapper alone, pass `commInternalRoute(..., { enabled, keys, rememberNonce, now })`.

## 3. Keys, nonces and replay

**CRM keys (G5 contract §3.3, amending p1-5 Step 7).**
- The keys live in the file `/opt/unnatify-secrets/crm/comm_signing_keys`, owned by uid 1001 with mode 0400. It is switched on with `CRM_COMM_SIGNING_KEYS_HOST_FILE` and mounted into **web only**. The worker does not get it, because it verifies nothing.
- It uses the same JSON as the sender's `signing_keys` file: `{"current":{"id","secret"},"previous"?:{…}}`. Both sides use one parser (contracts `parseCommSigningKeys`), and a test checks that it matches the service's own parser input for input.
- The loader refuses:
  - a missing file, a non-regular file (which includes the `/dev/null` placeholder) and a directory;
  - in production, a file readable by group or others;
  - an empty file, or one larger than 8 KiB;
  - unknown fields, a key shorter than 32 characters, and `previous` equal to `current`.
- A good file is read once per path. A failure is retried after 30 s.
- **Rotation:** replace the file, then recreate web. A bind-mounted secret keeps pointing at the old inode until the container is recreated, so web must be recreated anyway. This follows the existing p1-5 order: CRM first (current = new key, previous = old key), then the sender, then remove `previous` after more than 10 minutes.

**Nonces.**
- `insert into "CommServiceNonce" … on conflict ("keyId", nonce) do nothing`. The result is `true` only if a row was inserted, so the primary key decides between concurrent duplicates.
- The insert runs only after the signature is valid (`verifyCommRequest` calls it last), so unsigned traffic cannot fill the table.
- The TTL is 5 minutes, longer than twice the 60 s skew window, so a request whose nonce has been purged is already refused by the timestamp check.
- The insert runs `*AsSystem`, because this is a platform table with no tenant. `crm_app` keeps BYPASSRLS after the restricted-login release (`harden-db-roles.sql`), so the policy-less RLS on the table does not block it.

## 4. Expired-nonce cleanup: written, not registered (coordinator action)

- `purgeExpiredCommNonces(limit = 1000)` deletes at most `limit` expired rows (clamped to 1–10 000), oldest first, with `for update skip locked`, and returns the count.
- Registering it as a job requires editing `scripts/worker.ts`, which has uncommitted P0 changes (G5 redaction and keyring startup). The worker refuses to start if a registry entry has no processor, so the registry entry cannot be added alone. Two hunks are needed, to be added after the P0 commit:
  - `src/lib/server/job-registry.ts`:
    ```ts
    "communications.purgeServiceNonces": { name: "communications.purgeServiceNonces", queueClass: "operational", isRecurring: true, repeatMs: 5 * 60 * 1000, isTenantScoped: false, description: "Deletes expired communications-service request nonces (CommServiceNonce), at most 1 000 per run (Communications P1 WP-3)." },
    ```
  - `scripts/worker.ts` `RECURRING_PROCESSORS`: `"communications.purgeServiceNonces": () => purgeExpiredCommNonces(1000),` plus the import from `@/lib/server/comm-internal-nonce`.
  - Then update `tests/job-registry.test.ts` if it enumerates job names.
- Without the job the table only grows, by one row per signed request, and nothing breaks. Expect about 86 000 rows/day at one claim per second, so register the job before WP-5 starts claiming.

## 5. Service side

**`createCrmClient({ baseUrl, keys, fetch?, timeoutMs = 2500 })`.** Each call:
- builds the URL from the base URL's **origin** plus `/api/internal/communications/<operation>`;
- serialises the body once and refuses it above 256 KiB without sending;
- signs with the current key;
- sends `redirect: "error"` (a signed body is never re-sent elsewhere), sets a timeout, and sends `x-request-id`;
- validates a 200 reply against the operation's strict schema.

Results are codes: `CRM_KEYS_UNAVAILABLE`, `CRM_REQUEST_INVALID`, `CRM_REQUEST_TOO_LARGE`, `CRM_UNREACHABLE`, `CRM_TIMEOUT`, `CRM_NOT_FOUND` (API off, signature refused or route missing), `CRM_REJECTED` (4xx), `CRM_UNAVAILABLE` (5xx) and `CRM_BAD_RESPONSE`. A result also carries the CRM's stable `error` code when the reply has one. No result contains a secret.

**`crm_ping` readiness (sender only).**
- It is ready only when the ping returns 200 with the same contract version. That proves web is on `comm-net`, the flag is on, both sides hold the same key and the clocks agree within 60 s.
- A success is cached for 10 s, so frequent `/readyz` probes don't each add a nonce row. A failure is never cached.
- The events role has no such check and never calls the CRM.
- `config.ts` and `health.ts` were not changed: `CRM_INTERNAL_BASE_URL` already existed, and the check plugs into the existing readiness list.

## 6. Compose and deploy

- **web joins `comm-net`.** That network is `internal: true`; web keeps its other networks for egress. **This recreates web on its next `up -d`**, which `deploy.sh` does anyway, so ship it with a normal CRM deploy.
- **The CRM key file is opt-in.** With the switch unset, Compose mounts `/dev/null` and sets `COMM_SIGNING_KEYS_FILE` to an empty string. The API then stays 404 even with the flag on, and `docker compose config` keeps working.
- **`COMM_INTERNAL_API_ENABLED` comes from `.env`** (web's `env_file`). Compose never forces it on (tested).
- **`deploy-communications.sh <version> [--build] [--allow-unready a,b]`:**
  1. Checks that the compose file has the three comm services.
  2. Sets `COMM_VERSION` in `.env`.
  3. Pulls the image for both containers, or with `--build` builds it once through the sender (target `communications`).
  4. Runs `up -d --no-deps --wait comm-redis`, which leaves a running, unchanged comm-redis alone.
  5. Runs `up -d --no-deps --wait --wait-timeout 180 communications-events communications-sender`. That waits for the `/livez` healthchecks.
  6. Asks each container's `/readyz` through `exec node -e` (there is no published port).

  On failure, or on a signal, the script starts the previous `COMM_VERSION` again. On a first deploy, or a redeploy of the same version, it instead stops the two containers (fail closed) and puts `COMM_VERSION` back. It never names web, worker, caddy, voice-bot, ml-service, the website, postgres, redis or migrate, and it runs no migration (all tested).

  `--allow-unready crm_ping` lets the dark bring-up (release step 3, before the API is on) succeed. It is recorded as `ready-with-allowed` in `.deploy-history-comm`.
- **CI does not publish a comm image yet** (WP-1: build only). Until it does, use `--build` on the server, or publish the image first.

## 7. Test results (Node 24.24.0)

| Command | Result |
|---|---|
| WP-3 CRM-side files plus the contracts and signature suites (8 files) | **80 passed** |
| `npm run test:comm` | **25 files, 285 tests passed** |
| `npx vitest run`, first run | 413 files passed, 13 failed. **All failures were outside WP-3**: 12 files couldn't load because WP-10's in-progress `src/lib/server/platform-email-templates.ts` had a parse error, plus `log-redaction-guard`. |
| `npx vitest run`, re-run after WP-10 fixed that file | **433 files passed, 1 failed, 3 skipped. Tests: 5398 passed, 1 failed, 29 skipped.** The one failure is `log-redaction-guard`: it flags `src/lib/server/platform-email-dispatch.ts:76` (WP-10, not WP-3). |
| `npx tsc --noEmit -p .` | **0 errors** on the final run. Earlier runs were blocked by the WP-10 parse error; a scoped `tsc` over every WP-3 file was clean then too. |
| `npm run typecheck:comm` | 0 errors |
| eslint on every new or changed WP-3 file | 0 problems |
| `npm run lint:crm` | **0 errors**. One warning, outside WP-3: `src/lib/api.ts:127`, `no-location-assign-relative-destination`. |
| `npm run env:check` | CRM pass: **all 61 settings documented**, including WP-3's `COMM_INTERNAL_API_ENABLED` and `COMM_SIGNING_KEYS_FILE`. Service pass: fails on `COMM_SES_LIVE_CONFIRM` (and earlier on `COMM_SES_REPLY_TO` and `COMM_SES_EXPECTED_ACCOUNT_ID`), all read in the SES agent's in-progress `apps/communications/src/ses/settings.ts`. WP-3 adds no service setting. |
| `scripts/comm-internal-nonce-smoke.ts` on disposable PG16 (all migrations to 0175 applied) | **Passed, twice**: 1 of 16 concurrent inserts won (one connection each); one signed request delivered 20 times concurrently through the real route gave 1×200 and 19×404; the purge stopped at its limit and spared fresh rows; no secret, signature or nonce in any log line; smoke rows 0 afterwards. **Mutation:** with the primary key dropped, the smoke fails (the insert errors and the route fails closed). The cluster was removed afterwards and port 55438 is free. |
| `bash -n deploy-communications.sh` | ok (bash 3.2; shellcheck isn't installed) |

**Coverage against the brief:**
- valid, invalid, expired (±61 s), replayed, wrong audience (another audience constant, another path prefix, a query string), and previous-key grace and removal;
- flag off gives 404 with a valid signature, with no nonce written and no log line;
- body too large, both by `Content-Length` and by streaming, before any signature work;
- strict schema with no echo, contract version, nonce store down (503), handler error (500);
- no secret in any log line, in both the unit and the PG run;
- client ↔ route round trip with real signatures and a real key file, including rotation, and the sender's `/readyz` showing `crm_ping: true` through the real route handler.

## 8. Not validated

- Docker: `docker compose config`, web actually attached to `comm-net`, the sender resolving `http://web:3000`, the bind-mounted `crm_comm_signing_keys` with uid 1001 and mode 0400 inside web, and `deploy-communications.sh` against real Compose. Only stubs were used: `--wait` semantics, `exec -T` and the `config --services` output are assumed from Compose v2 documentation.
- A real `next start` serving the route (the handler was called in-process) and the proxy's `x-request-id` pass-through for this path.
- The cleanup job (not registered, §4).
- A fully green `env:check` and full suite. The remaining failures belong to the SES agent and WP-10, whose work is still in progress.

## 9. Recommended next step

1. **Coordinator:**
   - after the P0 commit, register `communications.purgeServiceNonces` (§4);
   - re-run `env:check` and `npx vitest run` once the SES agent has documented its settings and WP-10 has passed `platform-email-dispatch.ts:76` through the redactor.
2. **Runbook text to align (owned elsewhere, not edited):**
   - `docs/communications-p1/p1-5-aws-runbook.md` lines 157 and 169 still say `COMM_SERVICE_SIGNING_KEY_CURRENT` in `.env`. They should say the file `/opt/unnatify-secrets/crm/comm_signing_keys` plus `CRM_COMM_SIGNING_KEYS_HOST_FILE`, then recreate web.
   - `docs/runbooks/SECRET_KEYS.md` still lists that file as "(P1, not mounted yet)". It is now mounted into **web only**, not web and worker.
3. **WP-5:** mount claim, eligibility, payload and outcome with `commInternalRoute` (§2), and call them with `createCrmClient`.
4. **Release step 3/4 (operator, after approval):**
   1. Create both key files with the same key.
   2. Set `CRM_COMM_SIGNING_KEYS_HOST_FILE` and deploy the CRM. Web is recreated and joins `comm-net`.
   3. Run `deploy-communications.sh <v> --allow-unready crm_ping`.
   4. Set `COMM_INTERNAL_API_ENABLED=true` and recreate web.
   5. Re-run the sender's `/readyz` and expect `crm_ping: true`.
5. **Suggested LEDGER line:** "WP-3 implemented locally, then tested locally (wrapper, keys file, durable nonce, ping, sender client and crm_ping, web on comm-net, CRM key secret, deploy-communications.sh; PG16 nonce concurrency smoke passes; 80 WP-3 tests, test:comm 285); dark; not committed or deployed; cleanup job pending registration; see reports/WP-3-REPORT.md."
