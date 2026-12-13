# B09-C: fixed-purpose platform bootstrap

**Current follow-up, B09-D/P0-21:** [emergency controls](B09_EMERGENCY_CONTROL_CONTRACT.md) now pass local scoped/legacy authority, lifetime/restore/dry-run/rollback/CLI checks. The earlier emergency reproduction/next-task text below is historical. Next is remaining communications worker/inbound-HMAC review; P0 release remains incomplete. No production change.

**12 December 2026 · P0-20 · local implementation.** [Handoff](AGENT_HANDOFF.md), [progress](PROGRESS.md), [prior provisioning contract](B09_TENANT_PROVISIONING_CONTRACT.md). All D01–D23 remain mandatory. This advances D09 and T01/T03 prerequisites; B09 remains open for emergency controls and P0 release exit is incomplete.

## Authority and transaction

The first platform account precedes any saved actor or tenant. [bootstrapPlatformAdmin](../../src/lib/repositories/auth-admin-postgres.ts) now performs its fixed Role/User/PlatformAdmin creation on the existing CRM owner pool through `withClient`, with private begin/commit/rollback handling. No exported owner-transaction callback, service endpoint, new credential, framework or grant migration was added. Ordinary tenant transactions still fail closed and the future service gets no bootstrap permission.

- The [HTTP setup route](../../src/app/api/auth/bootstrap/route.ts) retains the existing timing-safe BOOTSTRAP_TOKEN comparison, trimming and production refusal when no token is configured. Existing local no-token behavior and trusted CI repository calls remain. The repository operation is not an authentication API: known HTTP callers must pass the setup guard, while CI owns its offline administrative credential.
- Preserve the early saved bootstrap-status check, existing `platform-bootstrap` advisory transaction lock and under-lock check for any active PlatformAdmin. A queued request rechecks after waiting; competing requests cannot create two active first admins through this operation. Existing semantics when all memberships are inactive are unchanged; no new lifecycle/one-time marker or token protocol was invented.
- Clear transaction-local `app.tenant_id`, `app.user_id` and `app.role_id` explicitly. Neither an ambient request/tenant nor stale settings on a borrowed owner connection are attributed to the new null-tenant account. The ambient context itself is untouched.
- Read the existing global SecurityPolicy on that same platform client after acquiring the lock, then run the existing password validator. The former ordinary null-tenant route read could hide the global row under restricted RLS. A PasswordPolicyError still maps to HTTP 400. Validation now follows the under-lock one-time check; an already-complete setup can therefore take precedence over weak-password feedback, also with HTTP 400. Trusted direct bootstrap/CI calls now also honor the saved global policy; they do not bypass it. Fresh CI defaults accept the existing seed password; custom stronger policies can legitimately require stronger setup credentials.
- Preserve bcrypt hashing, Super Admin permissions, active User and PlatformAdmin flags, timestamps and MFA defaults. Hashing remains outside the SQL transaction; the policy/one-time condition is checked inside after any wait. Setup returns the existing success result without creating a login session or cookie.
- Role, User and PlatformAdmin commit together. SQL failure or missing INSERT result rolls back all of them. `assertCommitted` prevents an aborted transaction being reported as success. The private branch accepts only the existing bootstrap input, not arbitrary SQL or a caller-selected execution subject.

This is a deliberate narrow CRM system operation using the existing owner credential, not certification of that credential for production runtime. The broader principal separation/actual grant transition remains open. No new AuditLog domain was added; the separate null-platform durable auth-audit destination still needs approval.

## Native evidence and limits

[Default bootstrap checks](../../scripts/lib/platform-bootstrap-check.ts) run in the generated PostgreSQL harness after B09-B. Database/role prefixes are checked; no development database or provider is contacted.

| Scenario | Required and observed locally |
|---|---|
| Actual setup/status handlers, both RLS modes | Production missing-token and wrong/missing supplied token refuse; global minimum password is honored; successful status changes true→false and no login cookie is issued |
| Saved result | One null-tenant User/Role, correct password hash, platform permissions and active membership; existing tenant fixtures unchanged |
| Role/User/PlatformAdmin failures | Three injected SQL faults, both modes, leave identical prior state |
| Competing setup | Two concurrent requests have one winner and one BOOTSTRAP_ALREADY_COMPLETE; no loser Role/User remains |
| Under-lock recheck | Hold real bootstrap lock, observe queued SQL, commit an external fixture member, release; queued bootstrap refuses instead of creating another |
| Scope and pool use | SQL trigger checks empty execution settings while a borrowed owner connection has deliberately stale settings. Foreign parent is restored and cannot read the new platform User through ordinary RLS. Both runtime connections and one of two owner connections are held; bootstrap still completes on the remaining owner connection |

The stale settings are restored by backend PID before leaving the fixture. Fault/scope trigger functions, created global accounts and temporary policy are removed before later checks/catalog capture. Unit route coverage also checks the transaction's password-policy error maps to 400. [P0-20](PROGRESS.md#p0-20--12-december-2026-b09-c-platform-bootstrap) owns final command outcomes, failed/unrun checks and cleanup.

Handler invocation is not a running Next ingress/proxy/CSRF/browser test. No claim of full CI/demo data seeding, production password-policy migration, representative load, new build/Docker/remote CI or real recovery. Existing reset/session/MFA, B09-A/B09-B and prior A02/B01/B02/B04/B05/B06 checks remain regression requirements.

## Emergency review and next task: B09-D

The [expanded audit](../../scripts/lib/auth-platform-transition-check.ts) now reproduces the remaining **emergency** transaction, rather than retaining a false bootstrap failure:

1. Resolve a real active fixture platform operator through the existing CLI resolver.
2. Give the fixture role explicit module/emergency-tenant table rights, request dry-run MARKETPLACE suspension for one exact generated tenant under restricted enforcement.
3. The existing per-tenant `withTransaction(null)` returns FAILED with a demonstrated row-level-security error. Entitlement/module audit/emergency state remains unchanged.
4. Owner-mode dry run returns SUSPENDED and also leaves no writes. B09 remains a blocker. Historical raw notification producer additionally reports B07.

Next implementation must preserve the existing [emergency module service](../../src/lib/server/module-emergency.ts), [CLI](../../scripts/module-emergency.ts), [native smoke](../../scripts/module-emergency-smoke.ts) and [operator runbook](../VPS_MODULE_EMERGENCY.md), with these concrete review items:

- Recheck saved active/non-deleted operator and membership at entry and after waits; resolver currently lacks User status validation and the internal suspend/lift functions trust their actor input. Do not treat caller flags/email as authentication or expose this to the service principal.
- Separate guarded global ModuleEmergency records from exact per-tenant scoped transaction/client/lock. Keep real actor/reason, dependent cascade, prior trial/end, unchanged-since restore, per-tenant failure reporting and dry-run rollback.
- Tenant notification delivery currently follows commit outside target context and swallows failures; under RLS a headless CLI can lose those notices. Preserve preferences/recipient checks and define target scope explicitly. Do not quietly claim new durable A03 delivery.
- Review same-module suspend/lift/add/close concurrency and cleanup. Global record creation/closure and per-tenant writes are separate today; lock ordering and global emergency lifetime must be tested, including close versus a queued addition. This is a source-inspected race risk, not a dynamically reproduced exploit in this slice.
- Retain the CLI's confirmation requirement for all-tenant suspension, case-insensitive operator lookup, status output, dry-run semantics and exit codes. Test actual restricted and legacy positive/negative, SQL rollback, prior-state restore, pending lock changes and isolated CLI commands before replacing the B09 failure.

Choose routine implementation within existing contracts; discuss genuinely new credentials/service operations/platform-audit domains before implementing them. Broader jobs/HMAC/API keys/SCIM, D23 inline/default-enabled dispatch, actual grants/defaults/external SQL, source/image/remote CI/load and protected DB/roles/files/keys recovery remain independent gates.

**State:** local source/tests/docs only. No persistent schema/migration, actual environment/role/default/flag/trigger change, normal-dev/VPS mutation, website edit, provider call, commit/push/deploy or production activation. Existing 0165–0167/A02 producer retain fixture-only status. **P0 exit incomplete; P1 not started.**
