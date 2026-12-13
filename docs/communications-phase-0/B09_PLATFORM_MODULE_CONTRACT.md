# B09-A: checked platform module operations

**Current follow-up, B09-D/P0-21:** [emergency controls](B09_EMERGENCY_CONTROL_CONTRACT.md) now pass local scoped/legacy authority, lifetime/restore/dry-run/rollback/CLI checks. The earlier emergency reproduction/next-task text below is historical. Next is remaining communications worker/inbound-HMAC review; P0 release remains incomplete. No production change.

**P0-19 follow-up:** tenant provisioning below is now locally implemented/tested in [B09-B](B09_TENANT_PROVISIONING_CONTRACT.md). Its old expected failure was replaced with a bootstrap reproduction. The next list below retains the P0-18 starting brief; bootstrap subsequently passed [B09-C](B09_PLATFORM_BOOTSTRAP_CONTRACT.md); current next is B09-D emergency controls.

**12 December 2026 · P0-18 · local implementation.** This is the module-management part of B09, not completion of B09 or P0. [Handoff](AGENT_HANDOFF.md), [progress](PROGRESS.md), [permission matrix](SYSTEM_CALLER_PERMISSION_MATRIX.md). All approved D01–D23 remain mandatory. It advances D09/D14/D23 and T01/T02/T26/T30 prerequisites without certifying the full acceptance scenarios.

## Authority and transaction contract

- Existing `requirePlatformAdmin` authentication, session and MFA checks remain on the HTTP routes. The new [saved-actor recheck](../../src/lib/server/platform-actor.ts) is an internal operation boundary, not a way to authenticate an arbitrary supplied user ID. Callers supply the server-resolved actor, never a body actor or tenant claim.
- Recheck exact saved User plus PlatformAdmin membership: active membership, active/non-deleted account. A supplied `isPlatformAdmin` flag, matching home tenant or legacy owner URL cannot substitute for this check. Membership remains a CRM-only global read; the tenant runtime role receives no PlatformAdmin grant.
- [withPlatformModuleTransaction](../../src/lib/server/module-entitlements.ts) establishes the exact target tenant and saved actor/role using the existing temporary context and ordinary transaction. It acquires the existing tenant module advisory lock, rechecks authority after any wait, verifies that the target exists on the same client, then runs the operation. The parent context/request ID is restored on success or failure. Null transactions still fail closed.
- RLS-on execution uses the restricted tenant pool. RLS-off execution retains the legacy owner transaction, but still checks saved platform authority. Its post-lock identity read reuses that client; requiring another owner checkout there deadlocks concurrent legacy changes with a two-connection pool. Restricted mode uses the fixed global owner read because membership is deliberately unavailable to the tenant role.
- No generic owner transaction callback, new credential, service endpoint, framework, environment setting or grant migration was added. The checked module callback exposes the existing target tenant client, not a privileged system client under restricted enforcement. Internal same-client primitives (`applyTenantModuleStatus`, existing `writeEntitlement`/lifecycle hooks) are not public authentication APIs or future-service grants.
- The recheck catches revocation committed while an operation waits for the module lock. It is not a global lock held on platform membership through commit: revocation after the final recheck, or concurrent account/home-role changes, still needs broader administrative-authority policy review. Do not claim universal authorization linearizability.

## Changed operations and preserved behavior

| Operation | Result / atomic boundary |
|---|---|
| Single module PATCH | Saved actor, exact target, module lock, catalog/core/availability/trial/dependency checks, entitlement, warning rearm, real actor audit and pause/restore share one transaction |
| Modules GET | Same checked target scope; catalog, entitlement and paused counts read sequentially on the caller client |
| Legacy feature-flags GET/PATCH | Existing six flag-to-module mappings retained. The entire PATCH uses one module transaction, including remaining TenantFeature read/write and response read. Failure of a later flag or lifecycle write rolls back earlier module/audit work |
| Access approval or decline | Checked platform discovery returns only the saved request's target tenant. The checked module transaction rereads exact request ID+tenant and locks it after the module lock. Approval's module change, lifecycle/audit and decision CAS commit together. Competing approve/decline has one winner |
| Resolution notice | Existing best-effort notice remains after commit, using the saved target scope instead of a foreign parent. It is not a durable A03 alert intent; delivery failure does not undo the decision. Durable notification redesign is outside this slice |
| Owner CLI smokes | Module switch/lifecycle smokes now select a real active platform member, never an arbitrary User plus a flag. They still run against generated fixtures in owner mode. Real callers without platform authority intentionally fail |

Existing module default-enabled and inline trial-expiry behavior is unchanged: it remains a D23 release gap. There is no change to pause/restore semantics, dependent-module rules, module UI styling or existing MFA/session/token protocols. Unrelated bundles, access-request listing/creation/withdrawal, module impact/health routes and other cross-tenant administration are not certified by this slice.

## Reproduction and acceptance evidence

The default [platform-module native check](../../scripts/lib/platform-module-check.ts) runs in the existing [isolation harness](../../scripts/communications-p0-isolation-check.ts), after the B08 checks. It refuses non-generated database/role names. Its grants and injected faults exist only in the disposable fixture and are not a service grant proposal.

- Invoke actual module PATCH/GET, feature-flags PATCH/GET and access-decision PATCH handler functions with signed sessions on real PostgreSQL, both RLS modes. Saved fixture MFA is enabled; no production bypass flag. Check forged platform JWT claims, target-body spoofing, persisted actor/target and foreign tenant untouched.
- Reject unknown, ordinary, revoked, inactive and deleted actors, including a same-tenant account with a revoked platform membership. Preserve foreign ambient context and RLS denial after a legitimate platform operation. Reject nonexistent target.
- Hold the actual advisory lock, observe the waiting runtime operation, revoke saved membership, release, and require denial with unchanged module state.
- Inject audit, pause-marker, request-decision and remaining feature write errors after earlier writes; compare state fingerprints to prove rollback. Preserve normal automation pause/restore and legacy dependency behavior.
- Race module dependencies and approval/decline; require one consistent winner. Exercise two concurrent runtime operations with a two-connection pool and existing module switch/lifecycle owner-mode scripts.
- Keep default B01/B02/B04/B05/B06/B08/A02 positives. Replace the obsolete B09 module-failure expectation with positive regressions; [expanded audit](../../scripts/lib/auth-platform-transition-check.ts) now reproduces the still-unfixed tenant-provisioning null transaction, with explicit Tenant INSERT grants and a row-level-security error check. A saved platform member and successful RLS-off provisioning remain controls.

Final command outcomes, failed iterations and cleanup are recorded in [P0-18](PROGRESS.md#p0-18--12-december-2026-b09-a-platform-module-transactions). Handler invocation is not a running Next ingress/CSRF/proxy/browser test. No new production build, Docker release, remote CI, representative load, provider call or real backup/restore is established here. Historical compile/demo restore evidence remains separately bounded.

## Next: B09-B provisioning, bootstrap and emergency operations

1. Keep these positive module tests and all B08 proofs. Start `auth-admin-postgres.ts::createTenantWithAdmin`, still a null transaction and now the actual B09 reproduction. Verify saved platform actor for HTTP creation, exact generated target scope, all core objects/statuses/stages/features/limits/module audits on one client, rollback and owner CLI/demo compatibility. Actorless trusted scripts are not permission to accept actorless HTTP provisioning.
2. Treat `bootstrapPlatformAdmin` separately: it precedes any saved admin or tenant. Retain setup-token guard, existing bootstrap lock and under-lock one-time check. Define a fixed-purpose private owner operation, not a generic exported owner callback. Test concurrency and failure rollback; do not change token/auth protocol casually.
3. Review `module-emergency.ts` global operation records versus per-tenant execution. Preserve saved operator verification, lock order, reason/real actor, dependent cascade, previous trials, unchanged-since restore, per-tenant failure reporting and dry-run rollback. Verify CLI controls under both modes before replacing its null transaction.
4. Do not remove B09 from wider findings until those operations pass. The remaining scanner/delegated-auth transition, future principal/operation approval, D23 dispatch policy, actual permissions/defaults, load/image/remote CI and recovery gates remain. The separate null-platform auth-audit schema question remains open.

**State:** source/tests/docs local only. No new migration; no normal development or VPS database/role/default/flag/trigger/environment change, provider send, website edit, commit/push/deployment or production activation. Migrations 0165–0167 and A02 producer changes retain their earlier fixture-only state.
