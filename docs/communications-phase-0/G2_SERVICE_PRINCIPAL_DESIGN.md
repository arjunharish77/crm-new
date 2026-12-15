# Group 2: communications service identity and operations (design for approval)

**Status: owner decisions 1–3 recorded (P0-33). P0-34 implemented the fixture role test and the signing module (not mounted); no production change.** Nothing in this document is implemented. No role, grant, endpoint, key, migration or production change exists because of it. It answers the P0 gate "concrete future principal/operation design approval" ([matrix §5 and checklist item 4](SYSTEM_CALLER_PERMISSION_MATRIX.md), handoff §8 group 2). The [approved specification](../Unnatify_Communications_Engineering_Spec.md) is the authority. This design adapts §3, §4, §5, §6 and §19 to the actual CRM. It does not change D01–D23.

## 1. The problem in one paragraph

D01 requires an independent communications service container. Today the CRM web and worker processes connect as `crm_app`, which on the VPS is a **superuser with BYPASSRLS**. The local tenant role is granted every public table. If the new service reused either credential, a bug or compromise in the service could read password hashes, reset tokens, every tenant's records and API-key secrets, or forge platform events. The service needs only a small set of things:
- claim an authorized message;
- learn the current eligibility and exact content;
- call a provider;
- record what happened.

This design gives it exactly that and nothing else.

## 2. Principles

1. **CRM stays the authority** (spec §3). It owns users, auth, RBAC, record/field scope, entitlements, consent, approvals, credits, files, activities, notifications and workflows. The service owns provider execution, attempts, durable provider-event intake and reconciliation.
2. **Negative by default.** The new role starts with no access. Every allowance is named here and tested by connecting *as that role*, not only through TypeScript guards.
3. **Tenant RLS is not authentication.** A service role can set any session variable, so RLS alone would let it act for any tenant. Authority over a message comes from a **CRM-issued claim** (lease + generation), checked by CRM on every later operation.
4. **Service writes are untrusted until CRM projects them.** Whatever the service writes directly is append-only intake. CRM's existing worker validates it against the claim before changing any CRM record (the B10/A03 pattern).
5. **Reuse, don't duplicate.** Existing services and tables are reused, not replaced:
   - `CommunicationOutbox` stays the canonical message;
   - the B10 worker, A03 outbox bridge and B04 writers stay;
   - the HMAC request-signing shape stays;
   - storage and entitlements stay.

## 3. Identities

| Identity | What it is | Rights | Change in this design |
|---|---|---|---|
| Migration administrator | Existing direct/admin URL used by `db-migrate-local.js` | DDL, ledger, grants | None. Also creates the `comm` schema and the service role's grants via a reviewed migration. Never given to the service |
| `crm_app` (web + CRM worker) | Existing runtime credential | Today superuser/BYPASSRLS on the VPS | **Unchanged by this design.** Its demotion is a separate decision (§9, question 3) |
| CRM tenant runtime role | Existing restricted path used when `ENFORCE_TENANT_RLS=true` | Tenant-scoped CRM tables | Unchanged |
| **`comm_service` (new)** | Database login for the communications container only | `LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT NOREPLICATION`, no role memberships. `CONNECT` on the CRM database, `USAGE` on schema `comm` only (**no USAGE on `public`**), no `CREATE` anywhere, no `TEMP`, no sequence or function rights outside `comm`, connection limit set from the measured pool budget | New |
| **Service signing key (new)** | Dedicated HMAC key for service → CRM private operations, with key id, current and previous | Signs requests; CRM verifies | New. **Not** the voice-bot secret, a JWT secret, the CRM master key or an API key |
| Central SES/AWS identity | AWS role/credentials for the platform SES account (spec §7 Step 5) | SES send, SQS receive/delete on the communications queues only | New in P1. Separate IAM; never in the CRM web container |

`comm_service` has no `USAGE` on `public`, so it **cannot name any CRM table**, whatever grants exist there.

> **Measured in P0-34 (fixture):** a role created exactly this way had no `public` USAGE in the generated database and was denied every probed CRM table, sequence, legacy helper, DDL and role switch. It **did keep `TEMP` on the database through PostgreSQL's PUBLIC default**, which cannot be removed for one role alone. Plan: in the `crm_app` hardening release (decision 3), revoke `TEMPORARY` (and confirm `public` USAGE) from PUBLIC, granting them explicitly only to roles that need them; verify the VPS defaults then. Until that release the service may create session-temporary tables but cannot reach CRM data through them. That one rule removes the 272-table, PUBLIC-default and A03-forgery risks the matrix lists.

## 4. What lives where

### 4.1 Schema `comm` (P1 additive migrations; the service writes here directly)

Only data the service produces, append-only. Each row carries `tenantId` (or an explicit platform scope), the CRM claim id and generation, and timestamps.

| Table (proposed) | Service rights | Purpose |
|---|---|---|
| `comm.attempt` | INSERT, SELECT own rows | One row before every provider call: claim id/generation, attempt number, provider account/region/connection, correlation, outcome (`ACCEPTED`, `REJECTED`, `TRANSIENT`, `UNKNOWN_ACCEPTANCE`), provider message id |
| `comm.provider_event_inbox` | INSERT, SELECT | Verified provider events (SES via SQS, webhooks) with provider event key/hash, provider timestamp, received time and redacted payload. A unique dedupe key makes transport redelivery a no-op. SQS/webhook is acknowledged only after this insert commits |
| `comm.service_heartbeat` | INSERT/UPDATE own row | Worker health/queue age for monitoring |

- **FORCE ROW LEVEL SECURITY** on every `comm` table. Policies restrict the service to INSERT and SELECT; no UPDATE or DELETE except its heartbeat.
- Foreign keys to `public."CommunicationOutbox"` are checked by the table owner, so the service needs no rights on the CRM table.
- CRM (`crm_app`) reads these tables to project them.

### 4.2 CRM private operations (the service calls them; CRM does the work)

Internal HTTP routes under `/api/internal/communications/*`, served by the existing CRM web app on the private Docker network. Caddy refuses them publicly; the routes also refuse a request without a valid service signature. Each operation is a fixed purpose; there is no generic SQL or "act as user" endpoint.

| Operation (matrix §5) | Request carries | CRM does | CRM never does |
|---|---|---|---|
| **claim** due work | workload (auth / interactive / transactional / campaign), batch size | Bounded fair selection (B10 discovery). Sets a lease with generation and expiry on each `CommunicationOutbox` row. Rechecks eligibility (below) and returns claim id, generation, lease expiry, channel, resolved sender/connection id, recipient and the **exact rendered content** | Return other tenants' rows, provider secrets in bulk, user/role data or anything beyond the claimed message |
| **eligibility recheck** (inside claim; also callable just before send) | claim id + generation | Current platform safety → tenant active/entitlement/trial → config → consent/suppression → approval → sender → credits/expiry (spec §4 order). Returns ok, or a stable error that cancels or holds the message | Trust a stored snapshot after a revocation |
| **resolve connection credential** | claim id + generation + connection id | Decrypts the credential for that one connection, for that claim, short-lived and never logged. Used for BYO/WhatsApp tenant credentials; the central SES account uses the service's own AWS identity instead | Hand out the CRM master key or credentials for other connections |
| **auth/system payload** | claim id + generation | Returns the sealed platform-auth payload (reset/OTP/invite) once. CRM stored it encrypted with an expiry no longer than the token's own validity. It is marked consumed when acceptance is recorded | Create tokens, read password tables, add tracking or put the payload into Redis or logs |
| **report acceptance / outcome** | claim id + generation + attempt id | Validates the lease and generation against the `comm.attempt` row. Moves the CRM status under the fence. Captures or releases the credit reservation exactly once. Writes the delivery event and starts effects after commit (the existing B10 writer) | Accept a stale generation, regress a later status or blindly resend |
| **project provider events** | (no call: the CRM worker polls `comm.provider_event_inbox`) | Matches each event by provider id, scoped by account/region/connection. Updates the message projection, suppression and consent safety effects, activity, notifications and workflows through existing writers and the A03 outbox. Leaves unmatched events quarantined | Assign an unmatched event to an arbitrary record |
| **file content** (when attachments land) | claim id + file id | Returns a short-lived, scoped storage URL for that object after checking scan status | Grant bucket-wide credentials or a host path |

Signed **after-acceptance effects stay inside CRM.** The service never writes `Activity`, `Notification`, `AuditLog`, `DomainEventOutbox`, consent, suppression or credit rows itself.

> **Amendment 2026-12-14 (recorded by the coordinator; owner-approved 13 Dec 2026).** **G2 §4.1 delta (M-3, owner-approved 13 Dec 2026, migration 0183).** `comm.attempt` gains a `BEFORE INSERT` claim fence, `comm.attempt_claim_fence()`:
> - it is in schema `comm`, `SECURITY DEFINER`, owned by the migration owner;
> - it has `search_path = pg_catalog, pg_temp`, `EXECUTE` revoked from PUBLIC, and `ENABLE ALWAYS`;
> - it reads the referenced `PlatformMessageIntent` / `CommunicationOutbox` row on the service's behalf. It admits an attempt only while that row is SENDING with the same `claimId`/`claimGeneration` and a lease not passed by the database clock. Otherwise it raises `P0001 COMM_ATTEMPT_FENCE`, which the service treats as "claim lost" (no send).
> 
> This is the one owner-privileged code path that a `comm_service` action triggers. It grants `comm_service` no new privilege: no public USAGE, no table rights, no callable function. "The service needs no rights on the CRM table" (§4.1) still holds. The fence works without BYPASSRLS because its owner owns the public message tables, whose RLS is not forced. Ops check 19 pins its body by `md5(prosrc)` and verifies the owner's read path, and the sender refuses to dispatch (readiness `attempt_fence`) when the fence is missing or broken.

## 5. Proving a request is the service's and is fresh

- **Signature.** The header is `x-comm-signature: k=<keyId>,t=<unix>,n=<nonce>,v1=<hmac>`. The HMAC is SHA-256 over `t.n.METHOD.path.sha256(body)` with the dedicated key; this is the existing voice-bot signing shape plus key id and nonce. The audience is fixed by the path prefix and a constant in the signed string (`crm-internal-comm`).
- **Freshness.** CRM rejects timestamps more than 60 s off. A nonce seen in the last 5 minutes is rejected (a small CRM table or Redis with SQL fallback; to be decided at implementation, see §8). The body is bound by hash, so a tampered body fails.
- **Rotation.** CRM accepts the current key and one previous key for a grace window. Keys live in Docker secrets or protected host files (spec §19). The rotation runbook goes in the release docs.
- **Claim fence.** Every operation after claim must present a claim id and generation that match the row's current lease. An expired or superseded lease is refused, so a stalled worker can't overwrite a newer one (the B10 lease pattern).
- **Not a user.** The signature proves "the communications service", never a user or tenant. Tenant and actor always come from the claimed CRM row.

## 6. Platform authentication email

The spec requires OTP, reset and invite emails to go through SES with reserved capacity (P1).
1. CRM creates a platform-scope intent (not a null-tenant business send). The rendered email is sealed with the CRM key and given an expiry of at most the token's validity.
2. The service claims it on the `auth` workload and fetches the payload once.
3. The service sends it with no tracking and no content history or lead activity.
4. The service reports acceptance; CRM marks the payload consumed and drops the plaintext.

Business feature switches never block it, and it never unlocks business sends.

## 7. Required tests before any of this ships (negative by default)

Run in the existing generated PG16 harness, connecting **directly as a generated `comm_service`-shaped role**.

| Category | Tests |
|---|---|
| Denied | Any read/write on `public` tables, including `User`, `PasswordResetToken`, `ApiKey`, `CommunicationOutbox` and `DomainEventOutbox`. `CREATE` in any schema. `TEMP`. Sequence use. EXECUTE on public routines. `SET ROLE` to any role. `UPDATE`/`DELETE` on `comm.attempt` and `comm.provider_event_inbox` |
| Allowed | INSERT/SELECT on its `comm` tables under FORCE RLS; heartbeat upsert |
| Signed operations, refused | Missing, wrong or old key; stale timestamp; replayed nonce; tampered body; another tenant's or an expired claim; stale generation; claim of a paused, suspended or expired message; credential request for a connection the claim does not use |
| Signed operations, behaviour | Acceptance captures credit once under concurrency. Unknown acceptance holds the reservation. Transport redelivery dedupes |
| Public routing | Caddy config refuses `/api/internal/*` from outside |

These sit alongside the existing B01–B20 checks; none of them may be removed.

## 8. Implementation choices I will make without asking (routine; listed so you can object)

- Internal routes live in the existing web container. No new listener or port.
- Nonce store: a small `comm`-adjacent CRM table with a 5-minute expiry. That's durable and needs no new Redis dependency.
- `comm_service` connection limit: start at 5 and settle it in the capacity work (group 4).
- The contracts package (`packages/communication-contracts`) holds the request/response types for these operations. No new framework.

## 9. Decisions for the owner (asked one at a time)

1. **How the service touches data.** Recommended: the split described here. Its own `comm` schema for attempts and provider events; everything about CRM data goes through signed CRM operations. Alternatives: (b) narrow direct grants on CRM tables such as `CommunicationOutbox`; (c) no database access at all, everything over HTTP.
2. **Service → CRM authentication.** Recommended: HMAC request signing with a dedicated rotating key, nonce and claim fence (§5). Alternatives: mutual TLS on the private network; short-lived signed tokens.
3. **When the CRM web/worker stops connecting as a superuser** (`crm_app` is superuser/BYPASSRLS on the VPS today). Recommended: as its own hardening release **before customer go-live**, after the backup/restore work (group 6), so a rollback is possible. Alternatives: at the same time as the communications service ships; or after go-live.

Answers are recorded below and in the handoff. Implementation of anything in §3–§7 starts only after the owner approves the design.

### Recorded answers

- **Decision 1 — data access (owner, 12 Dec 2026): "Split model".** `comm_service` sees only schema `comm` (attempts, provider event inbox, heartbeat); all CRM data and effects go through signed CRM operations (§4). Do not re-ask.
- **Decision 2 — service authentication (owner, 12 Dec 2026): "Signed requests".** Dedicated rotating HMAC key with key id, timestamp, nonce replay store and claim fence (§5). Do not re-ask.
- **Decision 3 — CRM restricted login timing (owner, 12 Dec 2026): "Before go-live".** `crm_app` moves off superuser/BYPASSRLS in its own hardening release before the first customer goes live, after off-server backup and a tested restore (group 6) exist, so it can be rolled back. Not bundled with the communications service release.

**Design status after these answers:** the three choices are approved. Next local steps, all within P0 and with no production change: (1) a negative-by-default `comm_service`-shaped role test in the generated harness (§7 denied/allowed rows, using a fixture-only `comm` schema); (2) the request-signing/verification module and nonce/claim-fence rules with unit tests, not yet mounted on a route. The P1 migrations, routes and service container follow the spec order.
