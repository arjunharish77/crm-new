# B09-D: checked emergency module controls

**P0-22 follow-up:** [B11 existing inbound HMAC](B11_INBOUND_HMAC_CONTRACT.md) is locally remediated/tested after initial worker/ingress review; B10 worker deferral is now reproduced. Earlier B09-D zero-finding evidence covered narrower boundaries and is historical; its default tests remain passing. Current next task is B10, not production activation.

**12 December 2026 · P0-21 · local implementation.** [Handoff](AGENT_HANDOFF.md), [progress](PROGRESS.md), [prior bootstrap/emergency review](B09_PLATFORM_BOOTSTRAP_CONTRACT.md). D01–D23 remain mandatory. This addresses D09/D23 and T01/T26/T30 prerequisites; it does not certify the future communications dispatch pipeline or close P0.

## Authority and scope

[Emergency service](../../src/lib/server/module-emergency.ts) remains a fixed-purpose CRM administrative operation behind the existing trusted [CLI](../../scripts/module-emergency.ts). Possession of an email string is not authentication: the CLI already needs the protected CRM administrative runtime environment. No HTTP endpoint, generic exported owner transaction, new service identity, SQL definer, grant migration or framework was added. The future communications principal has no emergency administration rights.

- Case-insensitive CLI email resolution now requires an active, non-deleted saved User and active PlatformAdmin membership. Internal suspend/lift entry also uses the shared saved-platform-authority checker; caller-supplied email, flags or a forged ID do not establish authority. Summary notices use saved email rather than supplied attribution.
- Recheck saved authority before and after acquiring the global operation lock, after waiting for the tenant module lock and immediately before each tenant transaction returns. This includes a wait during lifecycle DML. These are authorization checkpoints, not a database-wide lock against every concurrent membership edit. Already committed tenants are not rolled back when later authority is revoked; an authorization error stops the command.
- Global ModuleEmergency discovery/creation/closure stays on the existing guarded owner connection. Per-tenant entitlement, emergency-tenant, audit and pause/restore changes use exact target context, the existing module lock and a single transaction. Under enforcement they always use the checked restricted pool; no fallback. Target existence is rechecked after the lock. Temporary ALS scope preserves the parent/request ID.
- In legacy mode the private target transaction reuses the already held owner connection. It sets tenant/user/role locally, checks COMMIT and rolls back on errors. It does not change generic null-transaction behavior or lend the owner client to the future service.
- Dry-run uses the same authorization, locking, dependency and lifecycle paths, then rolls the tenant transaction back. It creates no global emergency, audit, notice or paused item. Actual commands retain per-tenant failures and successful work on other tenants.

The CRM owner credential is still a deployment prerequisite, not a certified least-privilege runtime. Wider platform-wide auth audit and actual role/credential/default/inheritance transitions remain open.

## Global lifetime and finite pools

Updated suspend/add/lift/close/empty-cleanup commands for one root module share a PostgreSQL **session advisory lock** keyed by `module-emergency:<root key>`. An outer SQL transaction cannot hold this lifetime lock: a newly created global record must commit and become visible before a separate restricted transaction can reference it. Global records and all tenants are deliberately not one atomic cross-tenant transaction.

Acquisition uses `pg_try_advisory_lock` with bounded backoff (25 ms increasing to 200 ms) and a 30-second wait budget. A waiting command releases its owner connection before backing off, avoiding pool starvation behind the command it is waiting for. Connection checkout and queries remain subject to existing pool/statement timeouts; the budget is not a hard wall-clock SLA. Authority is reread each attempt. Different roots can run concurrently, with shared tenant module locks serializing overlapping target effects.

The same connection explicitly unlocks in finally. If lock acquisition/unlock is uncertain or unlock reports failure, destroy that connection instead of returning a potentially locked session to the pool. Process/connection termination releases PostgreSQL session locks. A command error can follow earlier committed tenant work; inspect status and use a dry run before retrying. Lock cleanup is not a claim of crash recovery across every global/tenant boundary.

A lift holds the root lock through final close. A queued addition then rereads the global record and either joins an open emergency or creates a new one after close; it cannot attach to the closed record through the updated operations. Empty-record cleanup uses the same serialization. The existing unique partial index remains the second guard for one open emergency per root.

**Mixed-version limitation:** older CLI processes do not acquire this new lock. Drain/finish old emergency commands before any future approved rollout, and invoke commands from the reviewed image. Direct administrative SQL is also outside this application lock protocol. No running CLI/image was updated by this local slice.

## Restoration and notifications

Preserve original trial/end, explicit dependent inclusion, requirements-first restoration, changed-since protection, paused live work, reason/real operator attribution and existing terminal outcomes. A trial that ended while suspended stays suspended; an off requirement blocks restoring its dependent. Latest audit ties are now treated conservatively as CHANGED_SINCE instead of choosing an arbitrary equal-timestamp action. There is no new audit correlation column or history rewrite; restore is still based on existing state/latest audit, not a new immutable suspension token.

Tenant notices now run after business commit in an explicit target transaction, reusing that transaction for administrator discovery and checked notification inserts. Role must belong to the same tenant; active/deleted/preference checks remain in the existing writer. Platform notices reuse the held owner connection and the existing checked null-tenant destination. Internal reason is excluded from the default tenant notice; an explicit operator-authored tenant notice remains supported.

Delivery remains **best effort**, with no durable A03 intent added. A failed tenant notice transaction is rolled back and swallowed; it does not undo committed suspension/restoration. Notice selection is based on committed outcomes, and re-running an already covered suspension does not repeat the tenant notice. Do not promise durable delivery, retries or crash-safe notification completeness from this change.

## Native acceptance and evidence

[Default generated PostgreSQL checks](../../scripts/lib/module-emergency-check.ts) run after B09-C in the existing isolation harness, with database/role prefix refusal and fixture-only grants. The expanded audit retains restricted and legacy emergency dry-run positives rather than obsolete expected failures. Final outcomes and failed/unrun checks are recorded in [P0-21](PROGRESS.md#p0-21--12-december-2026-b09-d-emergency-module-controls).

Required scenarios in the durable native check:

- Both enforcement modes; actual suspend/lift/dry-run, exact target/foreign parent, saved inactive/deleted/revoked/non-platform actor denial, target/core guards and real operator attribution.
- Trial/end preservation, manual change, expired trial, tied audit, explicit dependents, lifecycle pause/restore, notices without internal reason and idempotent re-run.
- SQL faults at emergency-tenant, module audit and lifecycle boundaries; complete tenant rollback on suspend/lift, partial lift then retry.
- Real module-lock revocation during suspend/lift; real lifecycle row wait followed by revocation before commit.
- Held owner slot, simultaneous same/different roots with two-slot pools, stale runtime tenant settings, actual CLI confirmation/JSON/dry-run/status/partial and successful write/lift protocols.
- A lift blocked on a real tenant lock while an addition is queued; old record closes, addition uses a different open record, no unresolved rows under a closed record. Explicit check for leaked advisory locks.

No running HTTP/proxy/browser test is implied by these CLI/domain checks. Full worker/SCIM/HMAC/API-key effects, D23 inline/default-enabled communications dispatch policy, actual service grants, remote CI/image/package compatibility, representative load, provider accounts and protected real recovery remain independent gates. No full D/T requirement is closed by a narrow zero-finding fixture audit.

**State:** local code/test/documentation only. No persistent schema/dependency/env change, normal-dev/VPS role/flag/trigger/data action, website edit, provider send, commit/push/deploy or production activation. Prior migrations 0165–0167 and A02 producer remain fixture-applied only. **P0 exit incomplete; P1 not started.**
