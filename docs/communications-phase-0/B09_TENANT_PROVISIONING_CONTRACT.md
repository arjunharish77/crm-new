# B09-B: checked tenant provisioning

**Current follow-up, B09-D/P0-21:** [emergency controls](B09_EMERGENCY_CONTROL_CONTRACT.md) now pass local scoped/legacy authority, lifetime/restore/dry-run/rollback/CLI checks. The earlier emergency reproduction/next-task text below is historical. Next is remaining communications worker/inbound-HMAC review; P0 release remains incomplete. No production change.

**P0-20 follow-up:** bootstrap below is now locally implemented/tested in [B09-C](B09_PLATFORM_BOOTSTRAP_CONTRACT.md). Its obsolete expected failure was replaced with a real emergency dry-run RLS reproduction. The next list below retains the P0-19 starting brief; current next is B09-D emergency controls.

**12 December 2026 · P0-19 · local implementation.** [Handoff](AGENT_HANDOFF.md), [progress](PROGRESS.md), [B09-A module contract](B09_PLATFORM_MODULE_CONTRACT.md). All D01–D23 remain mandatory. This is a D09/D23 and T01/T30 prerequisite; it does not certify SES resource provisioning/T04 or complete B09/P0. Bootstrap and emergency operations remain open.

## Entry points and authority

| Entry point | Authority / compatibility |
|---|---|
| `POST /api/platform-admin/tenants` | Existing authenticated session, platform membership and MFA guard; existing strict Zod payload, password strength and conflict response conventions retained |
| `server/admin.ts::createTenantWithAdmin` | Requires an explicit creator in its TypeScript signature and runtime guard; no actorless HTTP wrapper |
| `auth-admin-postgres.ts::createTenantWithAdmin` with actor | Reuses `requireSavedPlatformAdmin`: exact saved active/non-deleted User and active membership, independent of supplied flags, home tenant or RLS mode. Rechecks after hashing/connection acquisition and after all seeds before commit |
| Repository without actor | Existing trusted owner-mode demo/CI scripts only: enforcement must be off and ambient context must have no user, tenant or request-scoped marker. Restricted or request execution refuses actorless provisioning. This compatibility branch is not an authentication API or future-service permission |

Callers still authenticate before constructing the creator. Knowing a platform user's ID does not authenticate a request. The internal saved-actor helper does not replace MFA/session/route guards. The legacy owner credential remains a broad release gate; no new credential or general owner callback is introduced here.

The [tenant creation route](../../src/app/api/platform-admin/tenants/route.ts) now reads the existing global creation policy through a fixed [platform-authorized global policy reader](../../src/lib/server/security-policy.ts). Previously the ordinary null-tenant read could lose that row under RLS and silently fall back to defaults. A new tenant has no own policy, so the creator's home tenant does not choose its password policy. Ordinary tenant and B01 auth policy readers retain their existing contracts. The repository's trusted script path retains prior direct-call password behavior; it does not become a new public password-validation endpoint.

## Transaction and preserved seeds

The [repository](../../src/lib/repositories/auth-admin-postgres.ts) generates the target tenant and uses existing `runWithTenantContext`/`withTransaction` with saved creator ID/role and that exact target. The parent context/request ID is restored afterwards. Under enforcement, DML runs on the restricted pool; legacy mode retains the owner pool. Saved membership is a fixed global CRM read: restricted roles get no PlatformAdmin grant. Legacy rechecks reuse the held transaction client to avoid exhausting a two-connection owner pool.

All these existing writes share that client and commit or roll back together:

- Tenant name, status and plan.
- Five default lead statuses.
- Optional chosen usage limits; omitted limits still produce no limit row.
- Tenant Admin Role and User, including password hash and timestamps.
- TenantFeature flags, every catalog entitlement and its real creator module audit.
- Three core ObjectDefinitions, the standard OpportunityType and four stages.

Module selection, unavailable/core/dependency validation, defaults and warning semantics are unchanged. The existing fixed-ID option remains repository-only for demo workflows; HTTP payload is strict and cannot supply actor/tenant/options. Inserting an already-existing fixed tenant ID fails and rolls back rather than updating/reseeding it. Duplicate admin-email uniqueness remains enforced by PostgreSQL; a losing concurrent create leaves no orphan tenant/seeds. No new request-idempotency protocol is claimed.

The final creator recheck catches a revocation committed during a blocked seed write and rolls back the complete tenant. It is not an actor/membership row lock held until commit; post-recheck changes and full administrative authorization linearizability remain broader policy review. No new AuditLog domain was invented: module provisioning audit and usage attribution retain their current schema. Platform-wide auth audit remains a separate unapproved domain question.

## Verification

[Default native provisioning check](../../scripts/lib/tenant-provisioning-check.ts), in the existing generated PostgreSQL harness:

- Actual tenant POST handler functions with generated signed sessions and enabled fixture MFA, both RLS modes; forged platform JWT, strict body actor/tenant spoofing, global minimum password enforcement and valid creation.
- Persisted hash/role/tenant, full catalog/core/unbuilt module selection, exact usage limits/flags/lead statuses/object/type/stages, saved creator audit and optional null creator compatibility.
- Ordinary, unknown, forged-flag, inactive, deleted and revoked creators denied. Foreign parent restored; new tenant's user remains invisible to that parent through ordinary RLS reads.
- Parallel creations complete with two-connection pools in both modes. Same-email concurrent attempts have one winner; the loser rolls back. Fixed-ID collision preserves the existing demo seeds.
- Inject failures at usage limits, User, module audit and StageDefinition; every seed and Tenant must roll back. Hold a real advisory barrier at StageDefinition, observe waiting SQL, commit membership revocation, release and require complete rollback under both modes.
- Context-free actorless owner compatibility, actorless restricted/request/server-wrapper denial and the actual legacy tenant provisioning smoke (now choosing a real platform member).

The [expanded transition probe](../../scripts/lib/auth-platform-transition-check.ts) replaces the obsolete provisioning-failure expectation with the still-failing **one-time bootstrap**: required fixture grants, real bootstrap lock/check, null-tenant User RLS denial, complete Role/User/PlatformAdmin rollback; owner bootstrap success and repeat refusal. Emergency execution remains source-inspected follow-up. B09 stays open; historical notification producer also reports B07. Final command results, failures and cleanup are in [P0-19](PROGRESS.md#p0-19--12-december-2026-b09-b-tenant-provisioning).

Handler invocation is not running Next ingress/proxy/CSRF/browser proof. Native fixture grants are not a production/service allowlist. No new build, Docker/remote CI, provider, representative load or real backup/files/keys restore is established. The full demo/CI data-seeding pipelines are not certified by exercising their provisioning operation.

## Next: B09-C bootstrap and emergency

1. Preserve B08/B09-A/B09-B positives and the global creation-policy regression. The current B09 reproduction is now `bootstrapPlatformAdmin`, not tenant creation.
2. Review actual setup route/token guards and trusted CI callers; keep one-time advisory locking and under-lock saved bootstrap check. Implement a private fixed-purpose platform bootstrap transaction, without an exported general owner callback or changed auth-token protocol. Test both RLS modes, concurrent bootstrap and rollback.
3. Review emergency global records separately from each tenant's checked operation. Preserve active saved operator, reason/audit, cascade, previous trials, unchanged-since restore, dry-run rollback and CLI failure reporting.
4. Do not enable global RLS from these passes. Remaining jobs/HMAC/API keys/SCIM, concrete future principal/operation approval, D23 inline/default-enabled dispatch, actual grants/defaults/external SQL, image/remote CI/load and protected recovery gates remain. Discuss genuinely new credential/platform-audit contracts before implementation.

**State:** source, tests and docs local only. No new persistent schema/migration, actual env/role/default/flag/trigger change, normal-dev/VPS write, website edit, provider call, commit/push/deployment or production activation. Existing migrations 0165–0167/A02 producer retain their earlier fixture-only state. **P0 exit incomplete; P1 not started.**
