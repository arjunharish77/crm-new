# B12: delegated API-key and SCIM request scope

**P0-25 follow-up:** the next SCIM mutation review below is now completed locally for the measured boundary in [B13](B13_SCIM_MUTATION_CONTRACT.md). Whole user/group/default/session/log/audit operations reuse one checked unit; real failure/concurrency controls pass. The B12 results below remain historical request-boundary evidence; full key administration/rotation/IdP/ingress/service-release limits remain open.

**12 December 2026 / P0-24. Locally implemented and tested. P0 exit incomplete; P1 not started.** Continues the existing CRM prerequisites under the [approved specification](../Unnatify_Communications_Engineering_Spec.md). No new credential type, service principal, endpoint, framework or database permission contract. [Current handoff](AGENT_HANDOFF.md), [progress](PROGRESS.md) and [traceability](TRACEABILITY.md) own continuation.

## Actual reproduction

The new [expanded probe](../../scripts/lib/api-key-transition-check.ts) reproduced three related problems before changes:

1. An enabled tenant's valid encrypted key succeeded in owner mode but failed FEATURE_DISABLED under restricted headless execution. Ordinary TenantFeature was read before the key's tenant context existed, falling back to API access disabled.
2. A valid HMAC digest followed by a non-hex suffix was accepted because Buffer.from(hex) truncated it. This required a correct digest; it was not proof that an attacker could forge one without the secret.
3. Successful authentication mutated an existing foreign request-scoped context. Subsequent handler SQL depended on that mutation, with no temporary callback lifetime or parent restoration.

Before-change ID-only expanded audit exited **2 for B12**; generated resources cleaned. The same probe now requires enabled authentication, malformed-signature rejection and unchanged parent scope as positive controls. Earlier B10/B11 controls remain.

## Reused implementation and changed contract

| Boundary | Current behavior |
|---|---|
| Credential discovery | Existing exact key-ID CRM system lookup, saved Tenant status, encrypted current/previous secrets and existing public key projection. No generic settings/credential reader or new owner callback |
| Proof | Existing bearer and timestamp/method/path/raw-body HMAC contracts retained. Digest must be exactly 64 hexadecimal characters; valid upper/lowercase hex remains supported. Existing rotation grace, five-minute window, expiry, active-key, workspace, IP and rate checks retained |
| Policy and usage metadata | Proof precedes ordinary feature reads. A temporary saved-tenant context clears user/role and preserves request ID. API access remains canonical TenantFeature policy. Last-used tracking is awaited best effort through ordinary scoped SQL with exact tenant/key predicates; it no longer needs a system UPDATE. A metadata SQL failure does not reject otherwise valid authentication |
| Authentication result | `authenticateApiKeyRequest` returns the same public authentication shape without mutating the caller's ambient store. It does **not** establish scope for a later unrelated SQL statement. Every domain caller must use the callback wrapper |
| v1 request lifetime | `runApiKeyRequest` authenticates once and runs handler work in the saved tenant/null-user/null-role scope. Success, denial and thrown errors restore the parent, including a requestScoped parent. No SQL transaction spans the handler. All six methods in the four existing v1 route files use it |
| SCIM preparation | Existing users read/write permission gate and saved creator lookup run in verified key scope. Reads do not require a write actor. Writes keep the real active, undeleted same-tenant User, key ID and SCIM change source |
| SCIM handler lifetime | `runScimRequest` prepares the context through existing authentication once, then runs domain work inside its temporary scope. All twelve Users/Groups collection/item methods use it. Existing SCIM error schemas/statuses, route parameters and raw-body cloning remain |
| Business authorization | Existing per-key module/action checks, all-tenant API record-scope contract, write-actor attribution, domain validation, admin-role protections and create-record idempotency calls preserved. No cookie-session fallback or automatic creator-role inheritance added |

Paths: [API-key repository](../../src/lib/repositories/api-keys-postgres.ts), [server facade](../../src/lib/server/api-keys.ts), [SCIM HTTP boundary](../../src/lib/server/scim-http.ts), `src/app/api/v1/*/route.ts`, `src/app/api/scim/v2/{Users,Groups}/**/route.ts`. The installed Next route-handler guide was read; no framework dependency/version or public API shape changed. The three static SCIM discovery/schema endpoints remain unchanged.

A future agent must not reintroduce naked authentication followed by business SQL outside the wrapper. A callback grants only the verified tenant scope; its existing module/action/domain guards still own authorization. It does not grant generic CRM owner operations or a future communications-service credential.

## Acceptance and evidence

[Default native checks](../../scripts/lib/delegated-api-key-check.ts) run inside the existing [generated PG16 harness](../../scripts/communications-p0-isolation-check.ts), independently of SQL mocks.

- [x] Valid encrypted current bearer and signed requests work under restricted and legacy modes; ordinary feature/last-used reads/writes resolve the exact saved tenant.
- [x] Saved tenant/null actor/request ID inside callbacks; foreign parent and exception restoration; concurrent tenants and two-slot pools with held owner/runtime slots.
- [x] Restricted ordinary reads see only the credential tenant and deny a foreign key ID. Public auth results omit current/previous secrets.
- [x] Wrong bearer proof, malformed/truncated/non-hex/overlong digests, altered method/path/body and stale timestamp deny without running business callbacks.
- [x] Previous bearer/signed secret inside grace succeeds; expired grace denies. Legacy plaintext current secret still works.
- [x] Inactive/expired key, suspended workspace, disabled API access, IP refusal and absent per-key scopes deny. Existing unit rate-limit refusal remains passing; native Redis is intentionally disabled.
- [x] Actual v1 lead/opportunity/combined POST validation and lead/type GET permission handlers execute with saved scope, retaining existing errors. These are not successful real create-record requests.
- [x] Actual SCIM Users/Groups list handlers and foreign user-ID handler run real SQL with no cross-tenant users returned. Invalid SCIM create body retains its 400 response.
- [x] SCIM writes resolve a real User and SCIM key/source; inactive, deleted or foreign creator denies write preparation. Existing read-only no-write-owner policy remains unchanged.
- [x] Injected last-used UPDATE failure remains best effort and restores scope. Generated fault functions, keys and test feature changes are cleaned/restored before catalog capture.
- [x] Six new unit cases cover noncanonical signature suffixes, proof-before-policy ordering, foreign request-store/exception restoration and disabled callbacks; existing encryption/rotation/SCIM actor/admin-protection tests pass.

Node **24.24.0**, PostgreSQL **16.14**. Full unit **341 files / 4,076 tests**; TypeScript and full CRM lint pass. Initial focused **5 files / 73 tests** passed before the six regressions were added. Initial TypeScript caught generated randomUUID defaults inferred as UUID-only parameters; test-helper arguments were widened to string and the check rerun successfully. No runtime implementation test failure was hidden.

Focused native CI-equivalent exit **0**. Expanded ID-only fixture audit **0 / NO_BLOCKERS_IN_TESTED_BOUNDARIES**; historical producer audit **2 for B07 only**. Before-change expanded audit was **2 for B12**. All generated databases/roles **0:0**, private clusters stopped/removed. Temporary logs: `/tmp/comm-p0-b12-{before,focused,unit,types,lint,final-lint,ci,after,historical}.log` plus native `-run` logs and scanner JSON. Durable source/scenarios and these limits remain when /tmp disappears.

## Limits, preserved policy and next task

The native harness calls real functions/handlers, not a running proxy/browser/IdP. It does not prove Redis rate counters/outage behavior, ingress body limits/header trust, full CRUD key settings guards, key rotation concurrency, successful lead/opportunity/combined creation or all SCIM write transactions. Existing B02 proves selected user mutations/seat/audit behavior, not every group/default mapping/deletion path. Business authorization is per existing key permissions; read-only keys remain service credentials independent of creator availability, while write actor preparation requires an active same-tenant creator. Changing that policy or inheriting creator record/field permissions requires a concrete review before implementation.

Auth policy is checked for the request's saved credential snapshot; this does not recall an already-started request on concurrent revocation or lock every key/workspace through arbitrary business work. Signing retains the existing pathname-only contract, not a new canonical query-string scheme. Last-used tracking is best effort, not an authorization/audit fence. The existing key/admin domains, full record/field transition and platform-wide auth audit remain separate gates.

Next: examine `scim.ts` create/patch/delete user and group/default mapping effects, real actor/source fields and partial failure/concurrent membership behavior. Source review shows multiple independent statements/best-effort effects; add generated positive/negative/fault controls before assigning a new finding or changing them. Preserve admin-email/role protections and B02/B12 proofs. No new SSO, IdP integration, privilege model or all-purpose owner callback.

No persistent migration/schema/index/grant/default/key/env/dependency/flag/trigger change, normal-dev/VPS mutation, provider call, website edit, commit/push/deploy or activation. Fixture grants on ApiKey/TenantFeature are not future-service authorization. Actual service credentials/permissions, D23/SES dispatch contracts, build/image/remote CI/full relevant smokes, load/Redis/queue budgets, storage/secrets/retention, protected DB/roles/files/keys/off-host recovery and reader-first notification release remain open. P0 is not complete.
