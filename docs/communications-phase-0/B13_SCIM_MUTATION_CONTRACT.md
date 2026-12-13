# B13: atomic SCIM mutations and real actor attribution

**P0-26 follow-up:** [B14/A04](B14_API_KEY_ROTATION_CONTRACT.md) now tests/remediates concurrent key rotation and owner-approved requester completion, without changing B12 independent-key/B13 SCIM policy. Remaining key creation/edit/revoke and broader service/ingress/release gates stay open. B13 evidence below remains historical for its own slice.

**12 December 2026 — P0 local implementation.** This extends the [B12 request boundary](B12_DELEGATED_API_KEY_CONTRACT.md) and [B02 user/seat writer](P0_IMPLEMENTATION.md). It is a prerequisite for D09/D23 and T01/T26, not implementation of the future communications service. All approved D01–D23 and T01–T30 requirements remain mandatory. No production, ordinary development database, website, migration, environment, dependency or credential change is included.

## Measured problem

The optional [generated audit](../../scripts/lib/scim-mutation-audit.ts) reproduced two failures before the application change, using the real migrated PostgreSQL 16 schema and a restricted runtime role:

1. A SCIM PATCH changed displayName through an independently committed user writer. An injected externalId UPDATE failure then rejected the request, but the new name remained saved.
2. A group CREATE requested a foreign-tenant member. The membership writer correctly rejected that user, but SCIM swallowed the error and returned success with a persisted empty group.

The before-change expanded ID-only audit exited **2 / B13 only**. The probe is retained as a positive control after remediation. Source inspection also found separate user email/session/reset/device statements, group default-role/sales mapping writes, best-effort success logs and deletion attribution to the API-key ID. Those observations motivated the transaction composition; do not misrepresent each as an independently reproduced exploit.

## Existing components reused

| Component | Use |
|---|---|
| Existing API-key proof, IP/rate policy and SCIM routes | Continue authenticating before domain work; B12 temporary handler scope remains |
| [scim-mutation.ts](../../src/lib/server/scim-mutation.ts) | Small private domain boundary around existing transaction/context helpers; not a new service credential or public endpoint |
| [CreateUnitOfWork](../../src/lib/repositories/create-unit-of-work.ts) | Existing client plus afterCommit hooks, reused by shared user writers |
| [User management repository](../../src/lib/repositories/auth-admin-postgres.ts) / [facade](../../src/lib/server/admin.ts) | Existing phone/reference/seat validation, user CRUD, permission-change audit and session policy; optional unit composes with the SCIM transaction |
| [Team repository](../../src/lib/repositories/admin-modules-postgres.ts) / [facade](../../src/lib/server/admin-modules.ts) | Existing team/member CRUD gains optional client support; standalone callers retain their own execution behavior |
| [Sessions](../../src/lib/server/sessions.ts), existing audit writer and ScimSyncLog | Required effects use the caller client; real User FK and key/SCIM metadata retained |

## Saved authority and transaction contract

1. HTTP still authenticates through the existing key proof before constructing ScimContext. Body parameters cannot supply the actor, key or tenant. The mutation helper is internal, not an independent credential verifier.
2. Require the prepared same-tenant real write actor, matching apiKeyId and SCIM source ID. Existing SCIM reads still have no write-owner requirement. Existing service-key users permission remains independent of the creator's role; no silent creator-role inheritance.
3. Temporarily establish the exact tenant/real actor, with no inherited role. Overwrite all execution settings transaction-locally in restricted **and legacy** modes. Parent scope restores after success or failure.
4. Acquire the existing tenant seat advisory lock first. SCIM mutations for one tenant serialize; unrelated tenants have different keys. This also avoids introducing a user/group lock order opposite to seat-changing user writes.
5. After the wait, reread and lock the active saved Tenant, current key, active/undeleted same-tenant creator and enabled API-access feature. Check key active/revocation/expiry and current users:write permission. Use wall-clock expiry after waiting, not the transaction start time. Holding these row locks prevents a concurrent external update from committing halfway through the mutation.
6. All required user/team/member/default mapping/session/reset/device, reconciliation log and tenant audit writes use this one client and transaction. Response serialization also uses the client and sees the saved uncommitted result. No nested user/team transaction, provider request or owner callback is introduced.
7. Shared composed user writers check the supplied client's actual tenant/actor settings. Their existing standalone path remains available. Existing committed-usage warnings run only after the transaction releases its connection; quota-denial warnings run after rollback. These warnings remain best effort and can have effects even when a quota request is refused; they are not part of the failed SCIM business mutation.

The current request is checked before doing the work. This does not turn API-key rotation into a new secret-version lock or recall a request already authenticated before rotation. Full issuance/rotation/admin semantics remain a separate review. These SQL locks can wait or produce a PostgreSQL deadlock/timeout under competing UI operations; the request must fail and roll back, not claim success. No automatic replay of an ambiguous mutation is added.

## User writes

- CREATE uses the existing password hash, references and seat checks, then saves externalId/status, sync log, resource and audit before commit. Random provisioning passwords are never returned or added to audit snapshots.
- PUT/PATCH lock the target user and current role. Administrator email changes are refused; an administrator's role remains managed in CRM. Requested administrator roles are refused. Default/requested roles must belong to this tenant and are locked while checked.
- Name/status/role, email/externalId, permission-change session revocation/audit, email-change session revocation/reset-link expiry/trusted-device deletion, success log and SCIM audit are atomic. A SQL error during role resolution is propagated rather than converted into an unresolved role and partial success.
- DELETE locks the saved target, deactivates and soft-deletes it, revokes sessions and commits log/audit together. deletedBy is the **real creator User ID**, not the ApiKey ID; audit metadata identifies the actual key and SCIM source.
- Existing seat limits, inactive provisioning, status semantics and supported PATCH attributes remain. This does not add SSO, new SCIM attributes or a provisioning password-delivery process.

## Group writes

- CREATE/PUT/PATCH/DELETE, externalId/name, all requested membership changes, configured role/sales-group defaults, session/permission effects, log and audit share the unit.
- Existing team is locked for mutations; member user/current role and default-role/sales-group references are checked within the tenant. Deleted or foreign added members are rejected. A foreign default mapping fails rather than producing a cross-tenant assignment.
- Only the existing ALREADY_TEAM_MEMBER condition is idempotent. Other membership/default errors propagate. Administrator group-default escalation and administrator role replacement remain prevented as before.
- Existing sales membership is a valid no-op. A suppressed required insert/removal/delete cannot be reported as success: verify the required saved row/removal or affected count. Missing member removals remain idempotent.
- No new group-routing UI, membership schema, uniqueness rule or broader SCIM PATCH grammar is added. Removing a member does not undo historical role/sales mappings; this preserves the existing mapping policy rather than inventing reverse synchronization.

## Local acceptance and evidence

Durable scenarios live in [scim-mutation-check.ts](../../scripts/lib/scim-mutation-check.ts), now part of the default [isolation harness](../../scripts/communications-p0-isolation-check.ts), and the optional B13 before/after probe. Existing SCIM mapping/admin unit tests use a mocked composition boundary; the native fixture independently exercises actual transactions, policy reads, SQL, rollback and locks.

The core native user/group CREATE/PUT/PATCH/DELETE sequence runs in both runtime modes. It covers duplicate adds, role/sales mappings, session/reset/device invalidation, real actor/deletion metadata, failed required log/audit/session/mapping statements, skipped writes and whole-state rollback. Additional restricted controls cover admin email/role protection, foreign mapping, quota refusal with inactive provisioning, inactive/expired/foreign-owner key refusal, real permission removal during an advisory-lock wait, parent restoration and limited pools. Concurrent duplicate group adds leave one membership.

Current verification results and failed test-driver attempts are recorded in [PROGRESS.md](PROGRESS.md); the [handoff](AGENT_HANDOFF.md) is the resume entry point. Temporary `/tmp/comm-p0-b13-*` logs aid this session; the checked-in test scenarios and this contract are the durable evidence.

## Permission and release limits

- Fixture grants for current CRM execution include SELECT and write permissions needed by PostgreSQL row locks on Tenant, TenantFeature, ApiKey and domain rows. They are **not** an approved future communications-service allowlist. No service should receive access to API-key secrets or general user administration based on this fixture.
- No persistent SQL schema/migration is added. Prior migrations 0165–0167 and ID-only notification activation remain fixture-only unless separately deployed by the operator.
- No running IdP/browser/proxy integration, complete SCIM compliance suite, idempotent retry ledger, large-group pagination/load, end-to-end key administration/rotation, global runtime transition, new service principal, provider, production build/image/remote CI or protected recovery signoff is claimed.
- Tenant-wide SCIM serialization and row-lock contention need representative load/IdP testing before release. Larger batches are not newly unbounded worker jobs or permission grants.
- **P0 release exit remains incomplete; P1 has not started.** Next: review the remaining delegated key-administration/rotation/shared-effect roots with actual generated evidence. New service identity, private RPC/job-proof/grants or a platform-wide durable audit domain requires concrete approval.
