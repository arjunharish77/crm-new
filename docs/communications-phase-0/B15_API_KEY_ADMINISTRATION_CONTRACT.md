# B15: API-key create, edit and revoke

**12 December 2026 — P0 local implementation, P0-29.** Requirements touched: D09/D12/D23 and T01/T11/T26 prerequisites. All approved D01–D23/T01–T30 remain mandatory. No migration, schema, environment, dependency, production, normal-development database, provider or website change.

This completes the key-administration review that [B14/A04](B14_API_KEY_ROTATION_CONTRACT.md) left open. Rotation and requester-completed approval keep their B14 contract. B15 brings the other three key writes onto the same checked transaction.

## Measured gap (before any change)

A new native probe, [api-key-crud-check.ts](../../scripts/lib/api-key-crud-check.ts), ran inside the existing generated PostgreSQL 16.14 harness. The expanded ID-only audit exited **2 for B15 only**, with the same results in restricted and legacy modes. What it observed:

| Area | Observed before |
|---|---|
| Saved authority | An edit that waited on the key-row lock still committed after the actor lost tenant admin while waiting. That included widening the key to `users: full`, which gives SCIM user administration. A waited revoke also committed. Create, edit and revoke trusted only the HTTP-entry role check |
| Audit | Create, edit and revoke wrote **no** AuditLog row, so credential issuance and permission changes had no history. Rotation already wrote a required audit |
| Atomicity | No transaction. An injected audit failure could not roll anything back, because nothing was audited |
| Input | A non-numeric or huge `rateLimitPerMinute`, a string `ipAllowlist`, an invalid `expiresAt` and a non-object `permissions` reached SQL as database errors (HTTP 500). A non-string name threw a TypeError. Three invalid creates stored keys: one with a past expiry (born expired), one with a CIDR entry that exact-IP matching can never satisfy (silently blocks every request) and one with non-boolean scope actions. A 201+ character name and untrimmed IP entries were stored |
| Revoke | Repeating a revoke overwrote the original `revokedAt` |
| Revoked keys | Rotation returned a new, unusable secret for a revoked key and changed its stored secret. Edit changed revoked keys |
| Impersonation | The domain edit and revoke functions accepted an impersonating actor. **This is not reachable over HTTP:** `IMPERSONATION_READ_ONLY_PREFIXES` in auth.ts already blocks every non-GET under `/api/settings/api-keys`. It is defence in depth, matching create and rotate |

Positive controls that already held: exact-tenant refusal of a foreign key ID, no foreign mutation, list redaction and the shown-once secret on create.

## Contract now

- **One checked transaction.** `withKeyAdministrationTransaction` in [api-key-rotation-context.ts](../../src/lib/server/api-key-rotation-context.ts) is the B14 helper generalised. B14's `withKeyRotationTransaction` now delegates to it unchanged. The shared helper:
  - refuses impersonation, naming the action;
  - sets the exact tenant and real-user scope and clears the role setting;
  - locks the saved key row (create has no row, so it skips the lock);
  - only then rechecks the saved active tenant administrator, or the saved PlatformAdmin, plus the active workspace and API Access.

  No new credential, service identity, grant or owner callback.
- **Validation before any write.** `parseApiKeySettings` in [api-key-input.ts](../../src/lib/server/api-key-input.ts) is a pure validator. Errors are `API_KEY_INPUT_INVALID:<field>`, which the routes map to a field-specific 400. Unknown body fields are ignored, as before.

  | Field | Rule |
  |---|---|
  | `name` | String, trimmed, 1–200 characters (blank → `API_KEY_NAME_REQUIRED`) |
  | `permissions` | Plain object; ≤50 module names matching `^[A-Za-z][A-Za-z0-9_-]{0,63}$`; each value `"full"` or a plain object of ≤20 actions set to booleans. Shape only: module names are not restricted, so existing and new modules keep working |
  | `ipAllowlist` | `null` or an array of ≤100 single IPv4/IPv6 addresses (`net.isIP`), trimmed and de-duplicated; empty → `null` (any IP). Ranges and host names are refused because authentication compares exact addresses |
  | `rateLimitPerMinute` | Finite number, rounded, 1–100,000 (previously 0 or less was silently clamped to 1; now refused) |
  | `expiresAt` | `null` or a parseable date string strictly in the future, stored as ISO. Revoke is the way to stop a key |

- **Create** inserts the sealed secret and writes a `CREATE` audit (`diff.operation = CREATE`) with the public key projection on the same client. It returns the secret once with `Cache-Control: no-store`; rotation already did this. A duplicate name is still a 400.
- **Edit** reads the locked row and refuses a revoked key (`API_KEY_REVOKED`). It updates only the validated fields and writes an `UPDATE` audit with before/after public projections (`diff.operation = UPDATE_SETTINGS`, `diff.fields`). PATCH is API-only; the settings UI has no edit form.
- **Revoke** is idempotent. An already revoked key returns unchanged, keeping its original `revokedAt`, with no write and no extra audit. Otherwise it sets `isActive=false`/`revokedAt` with an `isActive` predicate and writes one `UPDATE` audit (`diff.operation = REVOKE`). Two concurrent revokes serialize on the key lock: one write, one audit.
- **Rotation and rotation requests** refuse a revoked key (`API_KEY_REVOKED`, a 400 "create a new key instead"). The UI already disabled these buttons for revoked keys. All other B14/A04 behaviour is unchanged: current/previous secrets, the 24-hour grace, requester-only completion, replay and stale denial.
- **Required audit.** Any failed audit insert rolls back the create, edit or revoke. Audits never contain `secret` or `previousSecret` (the public projection excludes them; `previousSecretExpiresAt` is a timestamp).
- **UI.** The expiry date picker's `min` is tomorrow. The key expires at the start (UTC) of the chosen day, so "today" would already be past and is now refused.

## Verification (Node 24.24.0, PostgreSQL 16.14 disposable cluster)

- **Before:** expanded ID-only audit exit **2 / B15 only**, observations as in the table above.
- **After:** the default focused harness `--run --check-notification-ids` exits **0**. It now runs `checkApiKeyCrud` by default, and the result line states every B15 property. Expanded ID-only audit exit **0 / NO_BLOCKERS_IN_TESTED_BOUNDARIES**; historical producer exit **2 / B07 only**. All B01–B14/A02–A04 controls still pass.
- **Native B15 scenarios, both runtime modes:**
  - valid create with trimmed IP entries, the shown-once secret and parent-scope restoration;
  - real-user CREATE and UPDATE audits with before/after;
  - a rejected edit leaves the key unchanged;
  - revoke, repeat revoke and a single audit;
  - revoked-key rotation and edit refused, with the secret unchanged;
  - foreign-tenant edit and revoke refused;
  - impersonated create, edit and revoke refused.
- **Also native:** ten invalid create bodies refused, with no stored rows; injected audit-trigger failure rolls back create, edit and revoke; admin removed while edit or revoke waits on the key lock → `FORBIDDEN`, key unchanged; two concurrent revokes → one audit; no secret fields in any key audit.
- **Unit:** full suite **359 files / 4,330 tests**. New: `tests/api-key-input.test.ts` (24), `tests/api-key-crud-routes.test.ts` (11) and six new domain cases in `tests/api-keys.test.ts`. The existing key, encryption and rotation-route tests pass with the mock updated to the shared helper. TypeScript, ESLint on changed files and `npm run lint:crm` pass.
- **Harness fixture fix found during baseline:** before any B15 change, the unchanged tree's focused harness failed deterministically. The failure was in [communication-worker-check.ts](../../scripts/lib/communication-worker-check.ts) ("Worker must wait for the actual tenant lock"). Its lock-wait query filtered `usename like 'comm_p0_%'`, but legacy mode connects as the local admin. That user is `postgres` in CI and `comm_admin` here, so the wait was never seen. The filter now uses the generated database name and excludes its own backend. This was a test-fixture defect, not a product change. The earlier passing runs presumably used an admin role that happened to match the pattern, and CI as configured (`POSTGRES_USER: postgres`) would have failed.
- **Cleanup:** generated databases/roles **0:0**; the disposable cluster was stopped and deleted. Temporary logs in the session scratchpad (`b15-{baseline,before,focused,after,historical,unit,types,lint,eslint}.log`) are not durable evidence; this document and the probe are.

## Limits and what stays open

- These are real SQL/domain and route-handler calls, not a running browser, proxy, IdP or CSRF test. No production build, Docker image or remote CI run.
- Revocation does not recall a request that already authenticated (the B12 limit is unchanged). Last-used metadata stays best effort.
- The platform-support path (saved PlatformAdmin) is unchanged and not separately exercised for create/edit/revoke beyond the shared helper's B14 coverage.
- The rate-limit ceiling (100,000/min) and name length (200) are routine validation bounds, not product tariffs; change them in `api-key-input.ts` if needed.
- An approval *decision* on a revoked key is still allowed; its completion is refused by the revoked-key check. Other approval domains, a platform-wide audit domain, service principals/grants, D23/SES dispatch and all release gates (handoff §8 groups 2–7) remain open. **P0 incomplete; P1 not started.**
