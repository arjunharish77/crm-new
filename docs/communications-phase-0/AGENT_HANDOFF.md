# Communications: agent handoff and current state

**Last updated:** 13 December 2026 (P0-37 S3 copy tool). **Current phase:** P0, local engineering prerequisites. **P0 release exit:** incomplete. **P1:** not started.

This is the entry point for a new agent continuing the Communications specification work. It describes the latest working files, including uncommitted changes, rather than only the latest commit. The [progress log](PROGRESS.md) records completed slices; specialist documents retain detailed evidence. Current slice: **B16/B17 communication producers locally implemented/tested (P0-30): campaign save tenant scope/references/atomicity, queue-time sender/provider ownership, and system-originated messages (case survey, worker fallback, inbound case + auto-ack, which was broken in production). P0-31 B18/B19: system-started automations act as the automation's author; add-opportunity gets a stage. P0-32 B20: voice knowledge indexing is tenant-scoped and serialized. P0-33: Group 2 design written and its three choices approved by the owner. P0-34: comm_service-shaped role denied everything outside its comm schema (TEMP via PUBLIC default noted); signing module with tests, not mounted. Next: owner/operator inputs for groups 3–7**; no production change.

## 0. Quick start for the receiving agent

**Latest implementation: P0-32 / B20, 12 December 2026** ([contract](B20_VOICE_KNOWLEDGE_SCOPE_CONTRACT.md)): overlapping knowledge-indexing runs doubled a source's passages, and restricted mode always failed. Both fixed locally. **Previous: P0-31 / B18-B19, 12 December 2026** ([contract](B18_B19_SYSTEM_AUTOMATIONS_CONTRACT.md)): system-started automations failed on create-task (User FK), notified a non-existent "system" user, and add-opportunity failed for everyone (null stage). Fixed locally. One recorded incident: a mis-built smoke environment reached the normal dev DB with no-op migration steps only, verified unchanged. **Previous: P0-30 / B16-B17, 12 December 2026** ([contract](B16_B17_COMMUNICATION_PRODUCERS_CONTRACT.md)): forged campaign IDs could overwrite another workspace's running campaign in legacy mode; campaign/queue references are now tenant- and channel-checked; campaign save is atomic; the fake `"system"` user no longer breaks inbound case capture, case surveys or worker fallbacks. **Previous: P0-29 / B15.** API-key create/edit/revoke now validate input, recheck the saved admin after the key lock and commit a required redacted audit; revoke is idempotent and revoked keys refuse edit/rotation. A harness fixture defect (worker lock-wait role filter) was also fixed. Evidence: [B15 contract](B15_API_KEY_ADMINISTRATION_CONTRACT.md), [P0-29](PROGRESS.md). There are **seven remaining P0 work groups**, detailed in [section 8](#8-p0-exit-and-later-phase-dependencies); they are not seven individual defects and do not imply a completion percentage or fixed delivery time.

| Need | Start here |
|---|---|
| A prompt to paste into a fresh agent session | [NEXT_AGENT_PROMPT.md](NEXT_AGENT_PROMPT.md); copy the fenced prompt, then authorize continuation in that session |
| Current task and concrete acceptance checks | [Next starting brief](#concrete-next-starting-brief-remaining-p0-groups-need-owneroperator-inputs) |
| Mandatory requirements and reuse/gap analysis | Read the entire [approved specification](../Unnatify_Communications_Engineering_Spec.md), [main phase audit](../COMMUNICATIONS_PHASE_0_AUDIT.md) and [traceability](TRACEABILITY.md) |
| What was actually changed/tested last | P0-32 in [PROGRESS.md](PROGRESS.md) and the [B20 contract](B20_VOICE_KNOWLEDGE_SCOPE_CONTRACT.md); older build/restore evidence is historical |
| Safe test setup and expected exits | [Section 7](#7-verification-recorded-and-how-to-reproduce); use a disposable PostgreSQL 16 instance, never the normal development or VPS database |
| What is approved, what needs a decision | [Established authorization](#scope-and-authorization-already-established), the [Group 2 design answers](G2_SERVICE_PRINCIPAL_DESIGN.md#recorded-answers) and the [next starting brief](#concrete-next-starting-brief-remaining-p0-groups-need-owneroperator-inputs) |

**First session:** read the records, inspect the latest working-tree changes, take the next bounded caller review from the brief below, reproduce any gap in an isolated fixture and then implement only an authorized local fix. Do not restart the project from the September audit, reimplement completed slices, start P1, change production permissions or treat zero findings in the narrow fixture as P0 signoff. If the task is only to explain status or update documentation, stop at that deliverable.

**Concurrent work observed during P0-27:** Plivo route/server, voice-bot calling and webhook-sample tests changed outside this documentation task. See [P0-27](PROGRESS.md#p0-27--12-december-2026-detailed-receiving-agent-instructions-and-continuation-prompt). Preserve and inspect the latest relevant diffs before subsequent implementation; P0-26 test counts do not certify those newer changes.

## 1. Read first and resume safely

1. Read the repository [agent instructions](../../AGENTS.md), this handoff and the latest entries in [PROGRESS.md](PROGRESS.md).
2. Read the **entire** [approved engineering specification](../Unnatify_Communications_Engineering_Spec.md). All **D01–D23** decisions and **T01–T30** acceptance scenarios remain mandatory; a phased release does not waive later requirements.
3. Read [runtime permission findings](RUNTIME_PERMISSION_REVIEW.md), [P0 implementation](P0_IMPLEMENTATION.md) and the [notification rollout contract](NOTIFICATION_ID_ROLLOUT.md) before editing their code paths. Use [TRACEABILITY.md](TRACEABILITY.md) to connect a task to its requirements and tests.
4. Inspect current Git status, the relevant working-file diffs and applicable agent instructions. Preserve unrelated edits. Reconfirm this snapshot if the repository has changed; do not reset to the audit commit.
5. Next: **inputs for P0 groups 3–7**, asked of the owner one at a time (first: storage provider/region, shared with phase B). See the [brief](#concrete-next-starting-brief-remaining-p0-groups-need-owneroperator-inputs). Group 2's P0 pieces are done. Group 1's named items (B15–B20) are locally complete. Key administration (B12–B15/A04) and communication producers (B16/B17) are locally complete; preserve their checks. No global enforcement or production work.


### Scope and authorization already established

- The owner approved local P0 work against the latest working tree. Do not ask again whether to use uncommitted source.
- **A01 approved:** introduce a communications credit ledger and manual settlement within existing platform-admin/tenant usage areas, separate from partner invoices/payouts. This is approval for that domain direction, not evidence of an implemented ledger or approved prices/tax rules.
- **A02 approved:** locally implement opaque notification IDs, authorized CRM reads and the compatible-reader-first rollout. The owner initially requested design discussion, then said **proceed**. This decision is no longer awaiting approval.
- **A03 approved for local implementation:** [durable platform-alert outbox design](B04_PLATFORM_ALERT_OUTBOX_DESIGN.md). Reusing the existing table requires a new internal event/CRM worker contract and a narrow cross-scope acknowledgement/delivery bridge. The owner answered the concrete design request with “proceed”; do not request this approval again. Local bridge/producer checks now pass; future-service permissions, production load and release acceptance remain open; B05 discovery now passes its local checks. No production approval follows.
- **A04 approved:** owner selected “Requester completes the approved rotation and copies the secret once.” API-key approval is deferred; only the original requester may consume the approved current-key-version request and receive the secret once. Local implementation/testing complete; do not ask this choice again or give the secret to the approver. Other approval action domains retain their existing contracts. [Contract/rollout compatibility](B14_API_KEY_ROTATION_CONTRACT.md).
- **Delivery order (owner, 12 Dec 2026, P0-28):** asked whether the first customer's launch should use the existing SMTP/HTTP-connector messaging, fast-track SES, or fast-track WhatsApp, the owner chose **"Follow spec order"**: finish all seven P0 groups to their exit evidence, then P1. Do not re-ask or fast-track P1/P4 without a new owner instruction.
- **Go-live gate (owner, 12 Dec 2026, P0-28):** the first customer's go-live **waits for the new Communications module**; existing SMTP/HTTP-connector messaging alone is not the launch path. Communications therefore sits on the launch critical path.
- **Communications is the owner's priority (13 Dec 2026).** Phase B waits, except what P0 needs. **Owner approved building group 6 backups now** (= phase B B1, with phase B decisions D1/D2). Running in parallel:
  - B1 implementation (code, stand-in S3, disposable PG16 on port 55417);
  - the platform-wide audit design (B21, docs only, needs owner approval);
  - the credential storage/rotation contract (G5, docs only, needs owner approval).
- **Owner decisions on B21 and G5 (13 Dec 2026), approved for local P0 implementation:**
  - **B21:** no hash chain in v1; keep the platform audit forever (no automatic deletion); view/filter only, no export.
  - **G5:**
    - Q1 protected key file (not KMS);
    - Q2 rotate the master/signing key and DB passwords only when needed (procedure still built and tested; AWS keys every 90 days);
    - Q3 the owner holds offline copies, apart from the backup key's;
    - Q4 telephony header values write-only, signing secret shown once then audited Reveal;
    - Q5 audit reveals, service lookups and failures, plus hourly counts.

  Order: B21 first (G5's access audit depends on it), one migration in flight at a time. Do not re-ask.
- **B21 platform-wide audit design drafted (13 Dec 2026, docs only, awaiting owner decisions):** [B21_PLATFORM_AUDIT_DESIGN.md](B21_PLATFORM_AUDIT_DESIGN.md).
  - Design: an append-only `PlatformAuditLog` with one writer joining the caller's B08/B09 transaction, a trigger blocking UPDATE/DELETE/TRUNCATE (the migration runner re-grants DML today), a `PlatformAdmin` membership trigger and a minimal read route.
  - Code-read findings, to reproduce before fixing:
    - platform-admin tenant suspend/reactivate returns 500 after saving (audit actor lacks `isPlatformAdmin`; admin.ts:288);
    - networks PUT reported similar (unclear);
    - several platform audits silently lost or absent;
    - `/platform-admin/audit-logs` is always empty (it filters a NOT NULL column for null).
  - About 7.5–8 days. Three owner questions (hash chain first; it affects the schema).
- **G5 credential contract drafted (13 Dec 2026, docs only, awaiting owner decisions):** [G5_CREDENTIAL_CONTRACT.md](G5_CREDENTIAL_CONTRACT.md).
  - Approach: secrets stay sealed in their owning rows; a credential reference is an internal pointer; new `v2:<keyId>:` envelope encryption bound to tenant and purpose; the master key moves out of `.env` into a protected key file kept out of backups.
  - Findings: B1's plan put the master key in the nightly set (the coordinator told the B1 implementer to exclude it); the setup guide told operators to reuse `JWT_SECRET` as the master and file-signing keys (unverified on the VPS); ciphertext is not bound to tenant or column; the backfill misses four tables; no decrypt audit or log redaction.
  - About 10 developer-days in P0. Five owner questions.
- **P1 plan drafted (13 Dec 2026, docs only, not started):** [docs/communications-p1/P1_PLAN.md](../communications-p1/P1_PLAN.md) and its own [HANDOFF](../communications-p1/HANDOFF.md). It has 13 work packages and 8 owner decisions (Q1–Q8). P1 code starts only after P0 exit (owner: spec order); only the AWS account setup (E3) can begin earlier. Code findings:
  - no invitation email or email OTP exists today (decision Q6);
  - platform mail needs its own platform-scope intent (`CommunicationOutbox.tenantId` is NOT NULL);
  - platform-wide audit (P0 group 1) is a hard dependency.
- **Phase B coordination (13 Dec 2026, draft plan):**
  - group 6 = phase B B1;
  - phase B B4-11 adds PHONE to "unsubscribe from all" in the unsubscribe route;
  - B4-4 adds `CommunicationConsentHistory.evidence`;
  - after B2-6, `crm_app` is restricted (no superuser, DDL or PUBLIC TEMP) but row filtering stays bypassed until phase F.

  The CRM image's `pg_dump` is v15, so dumps run in the postgres container. The owner database URL lives only in a separate admin env file (the ml-service reads `DIRECT_DATABASE_URL` first).
- **Storage provider (owner, 12 Dec 2026, P0-35):** **AWS S3, Mumbai (ap-south-1)**, the same AWS account planned for SES. It is used for private files, attachments and archives, and for off-server encrypted backups, with separate buckets and keys for backups vs app files. Shared with phase B's backup decision. Creating the real buckets/IAM is an owner/operator action; no AWS resource is created by local work. Do not re-ask.
- **Group 2 design (owner, 12 Dec 2026, P0-33):** split data access (`comm_service` sees only schema `comm`; CRM data and effects through signed CRM operations); signed requests (dedicated rotating HMAC key, nonce, claim fence); **`crm_app` moves off superuser/BYPASSRLS in its own hardening release before customer go-live, after group 6 backup/restore**. [Design](G2_SERVICE_PRINCIPAL_DESIGN.md). Do not re-ask.
- **Launch line (owner, 12 Dec 2026, P0-28):** go-live requires spec phases **P0 through P3** complete with their exit evidence (SES system email, verified tenant domains/business email, full email campaigns/scheduling/A-B/drag-and-drop/approvals). Official WhatsApp (P4–P5) follows after launch; until then WhatsApp uses the existing HTTP connector. Spec §20 phases are still ordering proposals, not approved dates.
- **B06 local scope authorized:** owner said “proceed” with the recorded function/caller/permission task. Migration 0167 and the guard/tests are implemented locally; no database-wide default-ACL policy, new service identity or production permission change was authorized or performed.

- No production deployment, production role/grant/flag change, provider resource creation, live email/WhatsApp send or ID-only trigger cutover has been performed or authorized by this local work.
- Preserve working authentication, RBAC, record/field permissions, entitlements, workflows, reporting, notifications, storage and deployment behavior. Reuse them rather than building parallel systems.
- Do not modify the independent `apps/unnatividya` website. Do not restart it or shared services as a side effect. Existing SMS, telephony, ML and voice-bot implementations are outside this slice.
- Ask about genuine architectural conflicts or missing product requirements **one at a time**, before the affected implementation. Routine local implementation choices and documentation updates do not require repeated confirmation.

## 2. Document map and authority

| Document | Purpose / when to update |
|---|---|
| [Engineering specification](../Unnatify_Communications_Engineering_Spec.md) | Approved product authority. Do not silently rewrite decisions to match implementation |
| This handoff | Current status, approvals, boundaries, next task and commands; refresh at the end of each meaningful slice |
| [Next-agent prompt](NEXT_AGENT_PROMPT.md) | Copyable continuation instructions; keep its snapshot/next task aligned with this handoff, without replacing the full specification |
| [PROGRESS.md](PROGRESS.md) | Append-only work history and verification results; record failures, limits and the next action |
| [Phase 0 audit](../COMMUNICATIONS_PHASE_0_AUDIT.md) | Original reuse/gap analysis F01–F21, prerequisites G01–G10 and P0–P6 checklist. Its original audit-only statements are historical; dated updates/current handoff describe subsequent work |
| [TRACEABILITY.md](TRACEABILITY.md) | D01–D23, schema/specification mapping and T01–T30 coverage. Update affected rows/evidence without marking a whole requirement passed from a narrow test |
| [P0 implementation](P0_IMPLEMENTATION.md) | Detailed delivered safeguards, execution contracts, migration review, operator facts and verification limits |
| [Runtime permission review](RUNTIME_PERMISSION_REVIEW.md) | B01–B07 reproductions, source inventory and remaining restricted-role transition work |
| [A03 platform-alert bridge](B04_PLATFORM_ALERT_OUTBOX_DESIGN.md) | Approved internal contract, implemented event/producer/worker/lease/idempotency design and remaining acceptance boundaries |
| [System caller / principal matrix](SYSTEM_CALLER_PERMISSION_MATRIX.md) | Current credential/object/internal-operation boundaries, B08 remediation/B09 reproduction and next fixes |
| [Source inventory](SYSTEM_CALLER_INVENTORY.md) / [schema inventory](SCHEMA_PERMISSION_INVENTORY.md) | All matched source sites/classifications and fresh fixture relation/routine metadata; generated evidence with explicit limits |
| [Group 2 service principal design](G2_SERVICE_PRINCIPAL_DESIGN.md) | Approved identities, `comm` schema, signed CRM operations, job proof, auth payload, negative-by-default tests and recorded owner answers |
| [B20 voice knowledge scope contract](B20_VOICE_KNOWLEDGE_SCOPE_CONTRACT.md) | Classification of the last null-context transaction; tenant-scoped, bot/source-locked passage replacement; evidence and the stale smoke assertion |
| [B18/B19 system automations contract](B18_B19_SYSTEM_AUTOMATIONS_CONTRACT.md) | System-started runs act as the automation's author (single resolution point); add-opportunity stage; evidence, smoke results and the recorded dev-DB incident |
| [B16/B17 communication producers contract](B16_B17_COMMUNICATION_PRODUCERS_CONTRACT.md) | Caller map of every message producer, campaign save scope/references/atomicity, queue-time ownership, system actor rule and survey/fallback/inbound fixes; evidence and limits |
| [B15 key create/edit/revoke contract](B15_API_KEY_ADMINISTRATION_CONTRACT.md) | Input validation, shared key-administration transaction (saved admin after lock), required redacted audit, idempotent revoke, revoked-key refusal; native/unit evidence and limits |
| [B14 rotation / A04 approval contract](B14_API_KEY_ROTATION_CONTRACT.md) | Saved admin/key lock, secret/grace/redacted audit transaction, original-requester completion and replay/version guards; current key CRUD audit, UI and rollout limits |
| [B13 SCIM mutation contract](B13_SCIM_MUTATION_CONTRACT.md) | One-client user/team composition, saved key/actor/tenant locks, required log/audit/mapping/session rollback and preserved policies; native proof and release limits |
| [B12 delegated API-key contract](B12_DELEGATED_API_KEY_CONTRACT.md) | Pure credential proof, temporary API/SCIM handler scope, metadata, preserved authorization/actor policies, native evidence and SCIM next task |
| [B10 worker contract](B10_COMMUNICATION_WORKER_CONTRACT.md) | Metadata discovery, exact scoped worker/report transactions, provider/result boundary, real races/rollback tests and remaining limits |
| [B11 inbound HMAC contract](B11_INBOUND_HMAC_CONTRACT.md) | Exact pre-auth credential/verified callback scope, handler/signing/rotation proofs, known limits and historical B10 starting brief |
| [B09-D emergency contract](B09_EMERGENCY_CONTROL_CONTRACT.md) | Saved operator, exact tenant transactions, global lifetime/session lock, scoped best-effort notices, restoration and CLI proof/limits |
| [B09-C bootstrap contract](B09_PLATFORM_BOOTSTRAP_CONTRACT.md) | Fixed one-time platform operation, setup-token/global-policy/client/lock proof and concrete emergency review/next task |
| [B09-B provisioning contract](B09_TENANT_PROVISIONING_CONTRACT.md) | Saved creator, global creation password policy, atomic exact target/seeds, script compatibility, native proof and next bootstrap/emergency brief |
| [B09-A module contract](B09_PLATFORM_MODULE_CONTRACT.md) | Saved platform authority, exact target/client, atomic flag/access decisions, test limits and B09-B starting brief |
| [B08 password-write contract](B08_PASSWORD_WRITE_CONTRACT.md) | Credential proof, user lock/client, atomic reset/history/session/audit, pending token compatibility and platform-audit limitation |
| [B06 function permission plan](B06_FUNCTION_PERMISSION_PLAN.md) | Nine-function caller/action matrix, forward migration/guard behavior, native proofs, external SQL/default-ACL and release limits |
| [Shared writer contract](NOTIFICATION_AUDIT_WRITE_CONTRACT.md) | B04-A APIs, scope/client/recipient rules, remaining caller inventory and acceptance checklist |
| [Notification rollout](NOTIFICATION_ID_ROLLOUT.md) | A02 implementation, separate producer activation, compatibility and rollback. Consult before any notification deployment |
| [Earlier remediation plan](../../25_AUDIT_REMEDIATION_PLAN.md) | Reuse the WP07 pre-auth/system path classification; it is not proof of completed runtime isolation |

The spec SHA-256 at audit and handoff is `d0d1b45a96f110ab8c5a45d4ada193a554e3b3b50dd0e9e212b2509155bd36c6`. If records conflict, preserve the approved requirements and verify actual source/evidence; correct the status records rather than assuming a checkmark is release authority.

## 3. Working-tree and deployment baseline

| Item | Recorded state on 11 December 2026 | Consequence |
|---|---|---|
| Local repository | `/Users/arjunh/Documents/crm/crm`, branch `main`, HEAD `196c3e2609a249d1f73bbda5a93ecbb06ab0c6c2` | Large pre-existing dirty tree; P0 work is additional uncommitted source, tests and docs |
| VPS checkout | `/opt/unnatify-crm`; operator reported the same HEAD and clean `git status --short` | Ignored configuration and running image contents are not certified by Git status/HEAD |
| P0 deployment | No commit/push/deployment performed by this work; running-image provenance not verified | Do not claim local safeguards reached the VPS |
| Pre-existing deletion | `src/components/bulk-actions/bulk-update-status-dialog.tsx` | Leave deleted unless the owner separately requests restoration |
| Background work | Prior P0 test/build processes finished; disposable clusters/databases/roles were cleaned up | Old `/tmp` logs/build directories are evidence/artifacts, not running tasks |

Some modified files also contain earlier user work. The implementation map below identifies relevant paths, **not** an exclusive staging list. Do not `git reset`, discard files, restore HEAD, indiscriminately stage everything or reconstruct the patch from this handoff. No commit or push is requested by the documentation task.

## 4. Implemented locally

| Slice | Relevant source / tests | Result and remaining boundary |
|---|---|---|
| Restricted role/context guards | [runtime-role.ts](../../src/lib/db/runtime-role.ts), [transaction.ts](../../src/lib/db/transaction.ts), [query.ts](../../src/lib/db/query.ts); `tests/db-restricted-transaction.test.ts`, `tests/db-query-tenant-rls.test.ts` | Reject privileged/owner runtime roles and executable public-schema SECURITY DEFINER routines using qualified catalogs; require restricted URL when enforcement is enabled; transaction-local settings overwrite stale pooled context. Opt-in restricted transactions require a tenant. RLS-off legacy behavior retained. Function permissions and broader system paths remain open |
| B01 authentication policy | [security-policy.ts](../../src/lib/server/security-policy.ts), login/post-MFA routes, sessions/MFA/password-policy modules; `tests/security-policy.test.ts`, `auth.test.ts`, `mfa-verify-policy.test.ts`, `sessions.test.ts`, `mfa.test.ts`, `password-policy.test.ts`; [real-schema checks](../../scripts/lib/auth-policy-check.ts) | Subject-bound pre-auth policy verifies saved user/tenant and retains tenant/global/default precedence; ordinary reader stays scoped. MFA overrides/global roles preserved; foreign-role links fail closed. Tests cover both RLS modes/session/reset-strength/network behavior; shared auth writes/full HTTP transition remain open |
| B02 user scope and seats | [user-management-context.ts](../../src/lib/server/user-management-context.ts), auth-admin repository/server, user APIs, partner and SCIM callers, usage limits; `tests/user-management-context.test.ts`, `scim-write-actor.test.ts` and existing user/SCIM/admin tests; [real-schema checks](../../scripts/lib/user-management-check.ts) | Verified actor/target scope, active platform membership recheck, transaction/client reuse for references/phone/seats/DML, committed-usage warnings outside the transaction, inactive provisioning without an active seat, real key-creator SCIM audit source. Concurrent create/reactivation/partner caps and rollback pass; A03 now covers tested usage alert effects; wider caller/system transition remains open |
| B04-A shared writer foundation | [notifications.ts](../../src/lib/server/notifications.ts), [audit-write.ts](../../src/lib/server/audit-write.ts), suspicious-login and usage discovery callers; `tests/notifications.test.ts`, `audit-writer-context.test.ts`; [real-schema checks](../../scripts/lib/notification-write-check.ts) | Recipient ownership/preferences/active checks in INSERT; caller-client reuse and SQL-scope check; resolved-actor pre-auth path; narrow null-tenant platform destination; real audit actor/target validation. A03 now integrates tested usage/scoped-trial effects; wider caller review remains open; see [contract/checklist](NOTIFICATION_AUDIT_WRITE_CONTRACT.md) |
| B04-B usage scope/timezone | [usage-limits.ts](../../src/lib/server/usage-limits.ts), [date-format.ts](../../src/lib/server/date-format.ts), `tests/usage-execution-context.test.ts`, [real-schema checks](../../scripts/lib/usage-context-check.ts) | Headless seat checks require resolved actor or existing matching scope; missing/foreign scope fails closed. Supplied monthly reservation client also owns timezone/month reads, sequentially. Two-held-connection unlimited reservations/rollback and uncommitted timezone visibility pass. A03 now verifies finite-threshold rollback/commit and limited-pool behavior |
| A03 / B04 transactional alerts and durable platform delivery | [platform-alert-contract.ts](../../src/lib/server/platform-alert-contract.ts), [platform-alert-outbox.ts](../../src/lib/server/platform-alert-outbox.ts), usage/communication/trial callers, job registry/worker; [real-schema check](../../scripts/lib/platform-alert-check.ts), three new test suites | Counter/markers/tenant notices/internal intent share the caller transaction; standalone queue writes now own one transaction. Private fixed-purpose bridge atomically inserts checked deterministic platform notices and acknowledges fenced claims. Retries, competing workers, recipient checks and scoped trial effects pass. B05 now covers headless discovery; B06 privileges and wider caller certification remain open |
| B05 trial discovery and locked execution | [module-entitlements.ts](../../src/lib/server/module-entitlements.ts), [native checks](../../scripts/lib/module-trial-check.ts), `tests/module-trial-alerts.test.ts` | Fixed CRM-only discovery returns at most 200 saved entitlement/tenant/module IDs in stable due order. Exact saved ID/non-core module reread under tenant lock; competing warning/expiry, extension/conversion/deletion/replacement, re-warning, lifecycle/audit/intent rollback and parent/foreign scope pass. No service grant, migration or inline dispatch-policy certification |
| B06 function permissions | [0167 migration](../../migrations/0167_crm_function_permissions.sql), [runtime-role.ts](../../src/lib/db/runtime-role.ts), [native checks](../../scripts/lib/function-permission-check.ts), two DB unit suites | Eight unused legacy helpers become invokers with non-owner/PUBLIC/group/grant-chain EXECUTE revoked; active category helper retains ACL/signature and uses caller RLS. Qualified catalog guard rejects callable definers. Own/foreign/null, controlled regrant, group chains, owner/report/category/temp compatibility pass; actual service and production consumers remain unverified |
| Sender/provider ownership and defaults | [communications.ts](../../src/lib/server/communications.ts), [sender endpoint](../../src/app/api/communications/senders/route.ts), `tests/communication-sender-ownership.test.ts` | Validate tenant/channel/provider binding; reject foreign-ID conflict; advisory lock and atomic default reset/save preserve rollback/concurrency |
| Forward database constraint | [0165 migration](../../migrations/0165_communication_sender_provider_ownership.sql) | Composite provider key and tenant/channel sender reference; FK initially `NOT VALID`, protects new/changed references without silently repairing legacy rows. Existing normal dev/VPS database not migrated |
| Record contact authorization | [record-contacts.ts](../../src/lib/server/record-contacts.ts), `tests/record-contacts.test.ts` | Full E.164 comparison using shared parser/default country; linked lead reader respects scope/masking. No data backfill or general email-normalization migration |
| B08 password mutations | [password-policy.ts](../../src/lib/server/password-policy.ts), optional-client policies/sessions, three existing password routes; [native checks](../../scripts/lib/password-write-check.ts) and password unit tests | Tenant-scoped transaction, locked exact saved User/token, history/link invalidation/session/tenant-audit atomicity; pending token freshness, handler/SQL fault/concurrency/pool/platform controls pass. Null-platform durable audit and full ingress remain open |
| B09-A platform module management | [platform-actor.ts](../../src/lib/server/platform-actor.ts), module entitlements/access, platform module/flag routes, optional-client flag readers; [native checks](../../scripts/lib/platform-module-check.ts) | Saved active actor before/after module lock, explicit target transaction; module/lifecycle/audit and full flag batch/access decision atomicity. Scoped/legacy handlers, denial/races/faults and CLI checks pass. Bootstrap/provisioning/emergency remain B09; [contract](B09_PLATFORM_MODULE_CONTRACT.md) |
| B09-B tenant provisioning | [auth-admin-postgres.ts](../../src/lib/repositories/auth-admin-postgres.ts), required actor wrapper, checked global creation-policy reader and tenant POST; [native checks](../../scripts/lib/tenant-provisioning-check.ts) | Saved active creator before/within/at end of exact new-tenant transaction; all seeds/limits/module audit same client. Both RLS modes, actual handler, SQL faults, concurrent creates, seed-wait revocation and trusted actorless legacy scripts pass. [Contract/limits](B09_TENANT_PROVISIONING_CONTRACT.md); bootstrap/emergency remain |
| B09-C platform bootstrap | [auth-admin-postgres.ts](../../src/lib/repositories/auth-admin-postgres.ts), [setup route](../../src/app/api/auth/bootstrap/route.ts), [native proof](../../scripts/lib/platform-bootstrap-check.ts) | Private fixed-purpose owner transaction, empty execution settings, same-client global policy and atomic Role/User/PlatformAdmin. Real token/status, races, lock recheck, three SQL faults, parent/stale settings and held pool checks pass. [Contract/limits and emergency review](B09_PLATFORM_BOOTSTRAP_CONTRACT.md) |
| B09-D emergency controls | [emergency service](../../src/lib/server/module-emergency.ts), [CLI](../../scripts/module-emergency.ts), [native checks](../../scripts/lib/module-emergency-check.ts) | Saved active actor before/after waits, exact target/client, root lifetime serialization, finite pool reuse, dry-run/rollback/restore and scoped best-effort notices. Both RLS modes, faults/races/CLI pass. [Contract/limits](B09_EMERGENCY_CONTROL_CONTRACT.md) |
| B20 voice knowledge scope | [voice-bot-knowledge.ts](../../src/lib/server/voice-bot-knowledge.ts) `knowledgeTransaction`, bot/source locks; [native check](../../scripts/lib/voice-knowledge-check.ts) | Before audit 2 / B20 (legacy: overlapping runs doubled passages; restricted: always FAILED). Now both modes pass; Q&A part of the voice-bot-knowledge smoke passes (website section blocked by a stale assertion, handed to phase A) |
| B18/B19 system automations | [Automation engine](../../src/lib/repositories/automations-postgres.ts) (`runAutomationInSegments` actor resolution, add-opportunity stage); [native check](../../scripts/lib/system-automation-check.ts), `tests/automations-postgres.test.ts` | Before audit 2 / B18 (create-task FK, notification to "system", add-opportunity null stage for every actor). Now both modes pass; 10 automation smokes pass on a disposable DB (form-submit smoke has a stale platform-admin fixture, handed to phase A) |
| B16/B17 communication producers | [System actor](../../src/lib/server/system-actor.ts), [campaign save](../../src/lib/server/marketing-communications.ts), [queue](../../src/lib/server/communications.ts), case survey/inbound/cases/files repositories, campaign POST route, `serverError` mappings; [native check](../../scripts/lib/communication-producer-check.ts), `tests/communication-producers.test.ts` | Before audit 2 / B16, B17 (legacy cross-tenant campaign overwrite, unvalidated references, half-saved campaigns; inbound case capture, surveys and worker fallbacks failing on User FKs). Now fixed in both modes; 7 smokes pass on a disposable DB. No migration/env |
| B15 API-key create/edit/revoke | [Validator](../../src/lib/server/api-key-input.ts), [shared key transaction](../../src/lib/server/api-key-rotation-context.ts), [repository](../../src/lib/repositories/api-keys-postgres.ts), key routes/UI date picker; [native check](../../scripts/lib/api-key-crud-check.ts), `tests/api-key-input.test.ts`, `tests/api-key-crud-routes.test.ts` | Before audit 2 / B15 (waited edit by demoted admin, no audits, 500s/stored invalid keys, revokedAt overwrite, revoked-key rotate/edit). Now validated, saved-admin-after-lock, required redacted audit, idempotent revoke, both modes. No migration/env; browser/proxy/release open |
| B14 / A04 API-key rotation | [Repository](../../src/lib/repositories/api-keys-postgres.ts), [scoped writer](../../src/lib/server/api-key-rotation-context.ts), existing approval integration/settings UI; [native race](../../scripts/lib/api-key-administration-check.ts) / [completion](../../scripts/lib/api-key-approval-check.ts) | Concurrent predecessor/audit atomicity, saved actor denial, deferred approval and one-winner requester completion pass locally. Legacy pending requests require resubmission; rollout/other CRUD remain open |
| B13 atomic SCIM mutations | [SCIM business writes](../../src/lib/server/scim.ts), [private unit boundary](../../src/lib/server/scim-mutation.ts), existing optional-client user/team/session writers; [native scenarios](../../scripts/lib/scim-mutation-check.ts) | User/group/default/session/log/audit effects commit or roll back together; saved authority after wait, real actor/deletedBy, required-write checks, quotas/admin/foreign/concurrency controls pass. Full IdP/large-group/key-rotation release remains open |
| B12 delegated API-key/SCIM scope | [API-key repository](../../src/lib/repositories/api-keys-postgres.ts), [SCIM HTTP](../../src/lib/server/scim-http.ts), eight existing route files, [native checks](../../scripts/lib/delegated-api-key-check.ts) | Proof-before-policy/exact tenant, strict HMAC, ordinary metadata and callback lifetime tested in both modes; existing key scopes/write actor preserved; full mutations/ingress remain open |
| B10 CRM communications worker | [communications.ts](../../src/lib/server/communications.ts), [native checks](../../scripts/lib/communication-worker-check.ts), [contract](B10_COMMUNICATION_WORKER_CONTRACT.md) | Exact saved scope/lease, persistent deferral, atomic report/status-event and provider outside SQL transaction tested locally; future SES uncertainty/dispatch licensing remain open |
| B11 inbound HMAC | [verifier/scope](../../src/lib/server/inbound-webhooks.ts), existing public lead/case handlers, [native proof](../../scripts/lib/inbound-hmac-check.ts) | Exact active saved credential, timestamp/raw-body/current/previous proof, verified target/null user/role, pure verifier compatibility and plaintext test signing. Handler validation/duplicate/module-gate and parent/concurrent/pool checks pass; full new-record/file/idempotency/ingress remain open |
| B10/B11 expanded reproduction | [quiet-hours/HMAC probe](../../scripts/lib/communication-worker-ingress-check.ts), [expanded harness](../../scripts/lib/communications-p0-boundaries.ts) | Initial fixture reproduced both; current B10/B11 positive controls pass. Deferrals persist in both modes; quiet-hours path guarantees no provider call. Expanded ID-only audit now exits 0 for tested boundaries |
| Historical P0-16 review/tooling | [source scanner](../../scripts/communications-p0-system-inventory.mjs), [audit-only probes](../../scripts/lib/auth-platform-transition-check.ts), [matrix](SYSTEM_CALLER_PERMISSION_MATRIX.md) | At P0-16 both B08/B09 failed; subsequent B08 remediation is recorded above. Inventory/matrix remains useful; no application change in that historical review slice |
| Real-schema isolation harness | [entry point](../../scripts/communications-p0-isolation-check.ts), [boundary probes](../../scripts/lib/communications-p0-boundaries.ts), [.github/workflows/ci.yml](../../.github/workflows/ci.yml) | Creates its own database/roles, real bootstrap/migrations and positive/negative fixtures; refuses production mode/non-loopback target; cleanup in finally. Wider audit intentionally remains blocked |
| Notification content isolation, A02 | [notification-reader.ts](../../src/lib/server/notification-reader.ts), [shared listener](../../src/lib/server/realtime-notifications.ts), [SSE route](../../src/app/api/notifications/sse/route.ts) | Resolve routing metadata in CRM, then authenticated recipient/tenant content. Ignore raw broadcast content; bounded/coalesced reads, reconnect and cleanup. Browser event/UI contract retained. This is not a service credential grant |
| Notification verification / activation | [fixture checks](../../scripts/lib/notification-id-check.ts), `tests/notification-reader.test.ts`, `tests/realtime-notifications.test.ts`, `tests/notification-sse.test.ts`, [activation SQL](../../deploy/vps/sql/notifications-id-payload.sql) | Tested legacy producer and fixture-only ID producer, unauthorized/read/deleted/inactive/suspended cases and reconnect. SQL deliberately outside automatic migrations; reader-first rollout required |
| Toolchain/configuration documentation | [package.json](../../package.json), [VPS env example](../../deploy/vps/.env.example) | npm declaration aligned with existing Node 24/npm 11 engine requirements; commented existing settings clarified. No new framework/dependency or actual environment-file change |

P0 defines future service/job/idempotency/content/credit/queue contracts in [P0 implementation §2](P0_IMPLEMENTATION.md#2-p1-execution-contract-defined-by-p0); those contracts are **not** an executable P1 service. The full SES service, credit ledger, domain verification, durable provider-event ingest, message-history/storage extensions and official WhatsApp adapters/inbox are still planned work.

### Database changes: distinguish implementation, application and deployment

| Change | Disposable PostgreSQL fixture | Normal local development DB | VPS |
|---|---|---|---|
| Migration 0165 | Applied/tested, including valid/invalid ownership bindings | Applied — not by P0 work, but by the telephony stream's `db:migrate:local` run on 12 Dec 2026 (verified read-only with `npm run db:check-migrations`: 169 files applied) | Not applied by P0 work; actual current VPS migration ledger still needs release verification |
| Migration 0166, purpose-specific outbox indexes | Applied/tested; exact query uses partial index with 20,000 unrelated fixture events | Applied (same telephony-stream run) | Not applied |
| Migration 0167, nine-function permissions | Applied/tested; reapplication and controlled revoke/regrant compatibility verified | Applied (same telephony-stream run); telephony migration 0168 also applied | Not applied |
| ID-only notification producer SQL | Applied only with `--check-notification-ids`; legacy compatibility tested first | Not applied; historical producer retained | Not applied; historical producer not replaced by this work |
| Restricted-role enforcement | Generated restricted roles and opt-in/scoped probes exercised | Existing global setting unchanged/off at observation | Operator reported enforcement off and no restricted URL |

**Do not add the activation SQL to automatic migrations or `deploy.sh`.** Existing deployment migrates before replacing web; an old reader would miss ID-only events. Release all compatible readers first, verify each image, then obtain separate production cutover approval. After activation, rollback must retain an ID-aware reader. Full instructions are in the [rollout runbook](NOTIFICATION_ID_ROLLOUT.md).

## 5. Open runtime blockers and next task

B08/B09-A/B09-B/B09-C/B09-D/B10/B11/B12/B13/B14/B15/B16/B17/B18/B19/B20/A04 checks pass locally. Expanded activated-ID fixture exits **0 / NO_BLOCKERS_IN_TESTED_BOUNDARIES**, historical producer **2 for B07 only**. These are bounded caller/fixture checks, not whole-runtime release acceptance. B07 still requires separately approved rollout. Full caller/auth/SCIM/file/worker effects and actual credential/release gates remain open; normal-dev/VPS flags/producer are unchanged.

| ID / status | Work still needed | Acceptance evidence needed |
|---|---|---|
| **B01 — local policy-read remediation complete** | Subject-bound pre-auth reader/callers and real-schema tests implemented. Existing scoped resolver retained; no new grant/migration/flag | Policy precedence, mismatched/deleted/missing subjects, both RLS modes, MFA/global/foreign roles, session limits, reset strength and networks passed. Remaining auth/issuance/HTTP-flow transition remains a gate; see [implementation and limits](RUNTIME_PERMISSION_REVIEW.md#b01-local-remediation-subject-bound-authentication-policy) |
| **B02 — locally complete for tested user paths** | Actor threading, target transactions, reference/phone checks, post-transaction seat warnings and inactive provisioning implemented; SCIM reuses real API-key owner actor | Own/foreign/platform checks, concurrent creation/reactivation/partner caps, SQL rollback, tenant notices, session revocation and platform/SCIM audit attribution passed. Global enforcement/full SCIM and audit-atomicity signoff remain open; see [limits](RUNTIME_PERMISSION_REVIEW.md#b02-local-remediation-user-actor-transaction-scope-and-seats) |
| **B04 — tested reproduction locally resolved through A03** | Usage/scoped-trial effects and durable checked platform fan-out implemented; broader shared callers still require classification before global role transition | Same-client rollback/commit, queue-insert failure, two-held-connection finite limits, competing workers, stale leases, acknowledgement faults, retry exhaustion, malformed input and recipient rules pass. See [approved contract](B04_PLATFORM_ALERT_OUTBOX_DESIGN.md); future service grants/load remain open |
| **B05 — tested reproduction locally resolved** | Fixed bounded CRM metadata discovery and exact saved-ID/non-core reread in existing tenant transaction | Two tenants/headless/competing ticks, locked extension/conversion/deletion/replacement, warning rearm, lifecycle/dependency audit, intent-fault rollback, foreign RLS denial and parent scope preservation pass. Existing default-enabled/inline dispatch expiry policy remains a separate D23/T02 gap |
| **B06 — tested reproduction locally resolved** | Nine-function migration/guard and actual caller review delivered; future principal/default policy and external consumers still require release review | All eight legacy helpers deny execution by default; deliberate regrant obeys RLS. Group/grant-chain removal, qualified catalog guard, required category/owner compatibility and 21-check status smoke pass. See [plan/evidence](B06_FUNCTION_PERMISSION_PLAN.md) |
| **B08 — locally resolved for tested password mutations** | Saved-credential-proven tenant transactions/private null-platform branch; User lock and same-client policy/password/history/reset/session/tenant-audit | Both RLS modes and real POST handler functions, one-winner races, five SQL faults, token expiry while blocked, two-held-connection completion, context and saved platform denial pass. No complete platform audit/ingress/credential transition signoff |
| **B09 — tested module/provisioning/bootstrap/emergency paths locally resolved** | Guarded global operation and exact tenant/client scope retain lifecycle, audit, dry run and real actor; no blanket platform certification | Both RLS modes, revoked/forged/inactive/deleted controls, SQL faults, concurrency/finite pools and actual CLI pass. [B09-D contract/limits](B09_EMERGENCY_CONTROL_CONTRACT.md); notices remain best effort; broader worker/credential/release review remains |
| **B10 — tested boundary locally resolved** | Bounded ID discovery, exact tenant/message/report locked reread, empty actor scope, provider outside transaction, lease-fenced atomic status/event and recipient batches | Restricted/legacy quiet-hours, stale/paused/moved races, retry/recovery/exhaustion, faults/finite pools and mocked accepted sends pass. SES uncertainty, D23 dispatch and broader effects remain open |
| **B11 — tested HMAC/scope locally resolved** | Exact saved credential after timestamp/format checks, raw-body proof before scope, null user/role callback and existing domain gates | Both modes/handlers, rotation/malformed/wrong proof, parent/concurrent/pool and encrypted admin-test signature pass. Full new-record/file/idempotency/ingress and rotation-audit atomicity remain unverified |
| **B12 — tested delegated request boundary locally resolved** | Exact credential/proof then ordinary policy in saved scope; all v1 and SCIM Users/Groups methods use callback lifetimes, empty ambient actor and preserved write attribution | Both modes/actual validation-read-denial handlers, signature/current-previous, parent/pool/concurrent, unavailable write owner and metadata fault pass. Existing service-key scopes unchanged; complete mutations/ingress/record-field certification remain open |
| **B13 — tested SCIM mutations locally resolved** | Same-client user/group/default mapping/session/log/audit, saved authority after seat lock and real deletedBy/key source | Core CRUD both modes; fault/skipped-write rollback, quotas/admin/foreign mappings, concurrent group adds, permission removal while waiting, parent and limited pools pass. Full IdP/ingress/large-batch and key rotation remain open; [contract](B13_SCIM_MUTATION_CONTRACT.md) |
| **B14 / A04 — locally implemented/tested** | Lock saved tenant/key, current admin recheck, same-client credential/request/redacted audit and requester-only one-time completion | Before race reproduced in both modes; actual races/current-previous/bearer/foreign/parent/late admin removal/required audit/approval faults and replay/stale/deduped request controls pass. UI uses existing pages/dialog; no browser/whole-key-domain signoff. [Contract](B14_API_KEY_ROTATION_CONTRACT.md) |
| **B15 — locally implemented/tested** | Validate key settings before writing; create/edit/revoke in the shared key-administration transaction with saved-admin recheck after the key lock and required redacted audit; idempotent revoke; revoked keys refuse edit/rotation | Before audit reproduced all gaps in both modes; now native both-mode audits/rollback/waited demotion/concurrent revoke/foreign/impersonation and 10 invalid bodies pass. [Contract](B15_API_KEY_ADMINISTRATION_CONTRACT.md) |
| **B16 — locally implemented/tested** | Campaign save: supplied ID must be this workspace's (plus tenant-guarded upsert, POST ignores ID); provider/sender/template tenant+channel checks at save and queue time; campaign+steps+approval reset in one locked transaction | Before: legacy forged ID overwrote a running foreign campaign; references unchecked; failed step write half-saved. Now both-mode controls pass. [Contract](B16_B17_COMMUNICATION_PRODUCERS_CONTRACT.md) |
| **B17 — locally implemented/tested** | System actor never written to User FK columns (null, or recorded fallback for AuditLog); survey marker+message atomic under case lock; worker fallback and inbound ack via system actor | Before: inbound case capture failed on Case_createdBy_fkey (broken in production), surveys lost but marked, fallbacks lost. Now real job/worker/capture calls pass in both modes |
| **B18 — locally implemented/tested** | System-started runs resolve the automation's author (else first user) once in `runAutomationInSegments`; writes keep the automation change source | Before: create-task failed on Task_createdBy_fkey, default notification went to "system". Now both-mode steps complete with real-user attribution. [Contract](B18_B19_SYSTEM_AUTOMATIONS_CONTRACT.md) |
| **B19 — locally implemented/tested** | Add-opportunity picks the step's open stage of the workspace's type, else the first; no stage → loud failure | Before: every add-opportunity run failed (null stageId, NOT NULL). Now chosen stage used |
| **B20 — locally implemented/tested** | Knowledge passages written in the source's exact tenant scope (no user), bot then source locked, limit counted under lock; no null-context transaction remains | Before: legacy overlapping runs left 4 passages for 2; restricted always FAILED. Now both-mode single, overlapping and wrong-tenant controls pass. [Contract](B20_VOICE_KNOWLEDGE_SCOPE_CONTRACT.md) |
| **B07 — local implementation/fixture verification complete, activation pending** | Compatible reader and separate producer SQL exist; normal dev/VPS cutover remains unperformed | Preserve mixed-version tests; collect actual reader/image/trigger/browser/load evidence only during a separately approved rollout |

### Concrete next starting brief: remaining P0 groups need owner/operator inputs

Done locally:
- Group 1's named items (B15–B20);
- Group 2's design (owner-approved);
- Group 2's P0 pieces: the [fixture role test](../../scripts/lib/comm-service-role-check.ts) and the [signing module](../../src/lib/server/comm-service-signature.ts), not mounted.

What remains for P0 exit (§8) mostly needs inputs that engineering cannot invent:

| Group | Next concrete step | Input needed |
|---|---|---|
| 3 Release artifact | Clean install, fresh `npm run build` (heap note), Docker image build of the final tree, remote CI run | The owner's commit/push (owner commits once at the end) |
| 4 Capacity | Measured VPS CPU/RAM/DB connections/Redis policy under representative load; pool budgets | Operator access or measurements on the VPS |
| 5 Secrets/storage | **S3 driver implemented locally (P0-36)**: `src/lib/storage/s3-storage.ts`, wired into `file-storage.ts`, the health probe and env docs; unit tests plus a real-SDK smoke against a local stand-in. **Copy tool done (P0-37)**: `scripts/storage-copy-local-to-s3.ts`, a dry-run-by-default, resumable, verifying copy of existing local files ([report](S3_COPY_TOOL_REPORT.md)). Remaining: real bucket/IAM user (owner/operator; needs s3:PutObject, s3:GetObject and s3:ListBucket), a malware scanning engine (the placeholder still says clean), retention/lifecycle rules. **Note:** the Python ml-service keeps its scoring models on the shared local volume (`ml-service/app/storage.py`). The CRM never reads them, so the switch is safe, but that volume must stay mounted and be included in group 6 backups | Owner creates the bucket/IAM in ap-south-1; a scanning engine decision later |
| 6 Backup/recovery | **Planned as phase B task B1** ([PHASE_B_PLAN.md](../PHASE_B_PLAN.md), [b1](../phase-b/b1-backups-restore.md)); Communications reuses it, with no separate plan. Off-host encrypted backup plus a tested restore of DB/roles/files/keys; include the ml-service local volume | Phase B decisions D1/D2 and owner AWS setup; operator time |
| 7 Notification rollout | Compatible reader first, then separate producer activation | A deploy window approved by the owner |
| 2 (rest) | `crm_app` hardening release (owner: before go-live, after group 6); revoke PUBLIC TEMP then | Group 6 first |

Storage provider answered (P0-35): **AWS S3 Mumbai**. Next: plan groups 5/6 against it. Verify the existing storage abstraction's S3 mode, private object access, scanning/quarantine, retention and a backup/restore runbook. Then ask the next missing input (e.g. who operates the VPS for capacity measurements), one at a time. While waiting, the secondary phase A stream (telephony review, final gate) may proceed under prompt A.

## 6. Environment facts already supplied — do not ask again

These are dated observations, not permanent infrastructure guarantees. Re-measure only when needed for a later decision.

| Area | Known facts | Still unknown / limit |
|---|---|---|
| VPS capacity | 4 CPUs; 15 GiB RAM, 10 GiB available; no swap; one 193 GB filesystem, 45 GB used / 149 GB available | Snapshot, not representative peak. Need CPU/latency/queue trends, inodes, DB connections/locks, Redis policy/evictions and explicit pool/service budgets |
| Shared containers | CRM web/worker, independent website, voice bot, ML, Caddy, PostgreSQL and Redis all present | Common host/DB failure domain. Container stats showed the same host memory ceiling, not reserved per-service budgets |
| Voice bot | Owner is not using it temporarily and offered to stop if needed; it was **not** stopped | No immediate memory-based need established; do not silently change its deployment |
| Running web DB connection | `crm`, role `crm_app`, `rolsuper=true`, `rolbypassrls=true`, enforcement false, restricted URL absent | Confirmed web isolation blocker, not breach evidence. Other process credentials, ownership/grants, image provenance and actual server/catalog state need release verification |
| Staging/backups | Owner has **local development and production only**; reports demo tenants/data only and **no backups** | Generated local fixtures support engineering. A protected baseline/off-host backup and real file/key/application recovery remain rollout prerequisites |
| Normal local DB | `crm_dev`, PostgreSQL 17.10 at audit; privileged development role, enforcement off. 272 public tables; 265 RLS enabled, none forced | Catalog evidence is from the audit, not a current full recertification. No P0 migration/trigger cutover applied here |
| Production target/toolchain | Compose declares PostgreSQL 16; independent native PostgreSQL **16.14** test clusters used locally; Node **24.24.0** verification, npm 11 required | Default local shell previously resolved Node 23 / PostgreSQL client 14; explicitly verify tools before running checks. Compose declaration is not a live server-version query |

Do not demote `crm_app`, reuse its owner credentials in the new service, turn on `ENFORCE_TENANT_RLS`, switch production database URLs or change shared grants to make a single test pass. Role-attribute validation alone does not cover function execution or raw database channels.

## 7. Verification recorded, and how to reproduce

**Historical B08/P0-17:** Node 24.24.0 **339 unit files / 4,052 tests**, TypeScript/full CRM lint and focused PG16.14 pass. Expanded activated audit reports B09 only, historical producer B07/B09; both exit 2. All generated resources cleaned (0:0). The three actual password POST handlers run against real SQL in the harness, not a running ingress/proxy/browser. Build/Docker/remote CI/load/real recovery not rerun. [B08 evidence/limits](B08_PASSWORD_WRITE_CONTRACT.md).

### Latest completed implementation evidence, 12 December 2026

**P0-34 / Group 2 (current):** Node 24.24.0, disposable PG16.14. Full unit **361 files / 4,367 tests** (new `tests/comm-service-signature.test.ts`, 21); TypeScript, ESLint, `npm run lint:crm` pass. Focused **0** (25 PASS, includes the comm_service role check); expanded ID-only **0**; historical **2 / B07 only**. Generated DBs/roles **0:0**; cluster removed.

**P0-32 / B20 (previous):** Node 24.24.0, disposable PG16.14. Full unit **360 files / 4,346 tests**; TypeScript, ESLint, `npm run lint:crm` pass. Focused **0** (24 PASS); expanded ID-only **0**; historical **2 / B07 only**; before-change expanded **2 / B20**. Generated DBs/roles **0:0**; cluster removed.

**P0-31 / B18-B19 (previous):** Node 24.24.0, disposable PG16.14. Full unit **360 files / 4,346 tests**; TypeScript, ESLint (changed files), `npm run lint:crm` pass. Focused harness **0** (23 PASS); expanded ID-only **0**; historical **2 / B07 only**; before-change expanded **2 / B18**. 10 of 11 automation smokes pass on a disposable DB (form-submit: stale fixture, phase A). Generated DBs/roles **0:0**; cluster removed.

**P0-30 / B16-B17 (previous):** Node 24.24.0, disposable PG16.14. Full unit **360 files / 4,344 tests**; TypeScript, ESLint (changed files), `npm run lint:crm` pass. Focused harness exit **0** (22 PASS, includes B16/B17); expanded ID-only **0**; historical **2 / B07 only**; before-change expanded **2 / B16, B17**. Seven related smokes pass on a separate migrated disposable DB. Generated DBs/roles **0:0**; cluster removed.

**P0-29 / B15 (previous):** Node 24.24.0, disposable PG16.14. Full unit **359 files / 4,330 tests**; TypeScript, ESLint (changed files) and `npm run lint:crm` pass. Focused harness exit **0** (now includes B15 by default); expanded ID-only audit **0 / NO_BLOCKERS_IN_TESTED_BOUNDARIES**; historical producer **2 / B07 only**; before-change expanded audit **2 / B15**. Generated DBs/roles **0:0**; cluster removed. Harness fix: worker lock-wait check no longer depends on the admin role name (CI uses `postgres`). Build/Docker/remote CI/load not rerun. The rows below are the earlier B14 evidence.

| Check | Recorded outcome / scope |
|---|---|
| Historical P0-16 audit tooling | Read-only source scanner synthetic resolution tests, final TypeScript/touched lint, all three native fixture modes pass their documented expectations. Inventory 372 source sites/59 files; 272 table/49 routine metadata snapshot; B08/B09 were unfixed at that point |
| Unit suite | Latest B14/A04: **342 files / 4,091 tests passed** under Node 24. Historical B06: 339 / 4,048. Prior B01: 332 / 3,984; A02: 331 / 3,969, including 27 focused reader/listener/SSE tests |
| TypeScript / lint / declarations | `tsc --noEmit --incremental false` and full CRM lint pass for B14/A04; lockfile/env checks pass (all 50 settings documented; no dependency or env addition) |
| Production build | Latest B02 build passed in a temporary source copy under Node 24 using prior clean dependencies with matching dependency declarations/lockfile; website/environment files excluded, checkout `.next` untouched. Existing optional BullMQ/Valkey warning and 27 outside-root tracing exclusions from the temporary dependency symlink; compile evidence only, standalone/Docker packaging not certified |
| PostgreSQL 16 focused integration | Exact CI-equivalent `--run --check-notification-ids` passed, exit **0**; default B01 auth, B04-A writer, B04-B usage-context, B02 user-management, A03 platform-alert, B05 headless-trial and B06 function checks, real migrations, legacy/ID-only notifications, authorization and reconnect |
| PostgreSQL 16 wider audit | B14 expanded ID-only audit exits **0 / NO_BLOCKERS_IN_TESTED_BOUNDARIES**; historical producer exits **2 for B07 only**. Even an activated zero-finding result is narrow evidence, not full caller/service/P0 signoff |
| Targeted legacy DB smokes | Lead-status smoke: 21 checks; existing usage-limits smoke: 22 checks; module-lifecycle smoke: 30; module-health smoke: 18; session-revocation smoke: 6. Run in fixture-only child owner-mode processes; preserves RLS-off CLI/wrapper/anonymous same-tenant job callers. Not the full DB smoke suite |
| Generated-demo recovery | PostgreSQL 16 dump/restore preserved counts/content fingerprints of 272 public tables and restored sender RLS; real bootstrap + 166 SQL migration files / 167 applied ledger rows including base in that fixture |
| Cleanup | Generated databases/roles remaining: zero; independent temporary PostgreSQL clusters stopped/removed |

The demo restore used a second database in the **same temporary cluster** with roles already present. It did not prove cross-cluster role recovery, production backup, private object/key restore or application rollback. Fixture timing is not a production recovery-time objective.

Remote CI, full database smoke/API suites, real browser usability/session/SCIM workflows, Docker image release/scan, live provider integrations, representative load and full T01/T29 signoff were **not** established. B08 reset consumption/expired/self-service writes now have real handler/atomicity/concurrency proof; admin/email link issuance, platform-wide auth audit, full ingress and wider authentication transition remain open. Composed SCIM permission audits now share the mutation client and fail closed; standalone user callers retain their existing best-effort audit policy. B14/A04 unit/type/lint/PG16 evidence is current; build and demo restore remain earlier evidence.

### Commands and their side effects

Run from the actual repository root, using supported Node 24/npm 11 and existing dependencies. Do not replace the shared dependency installation just to refresh documentation.

```bash
cd /Users/arjunh/Documents/crm/crm
node --version
npm --version
npm test
npx tsc --noEmit --incremental false
npm run lint:crm
npm run lockfile:check
npm run env:check
```

For the database harness, first provide `LOCAL_POSTGRES_ADMIN_URL` in the test process environment for a **disposable loopback PostgreSQL 16 cluster**, with superuser permissions to create/drop only the generated fixture databases/roles. Keep credentials out of logs, chat and documents. The harness reads `.env.local`/`.env` and falls back to other DB URLs if that variable is absent; set the isolated target explicitly instead of relying on the fallback. `psql` must be on PATH. The native PostgreSQL 16 tools used locally are under `/opt/homebrew/opt/postgresql@16/bin`; do not hardcode ephemeral Node cache paths.

The harness rewrites the target database to `postgres`, creates random `comm_p0_*` resources, applies the real bootstrap/migrations there, clears Redis for its SQL-only checks, never calls a provider and cleans up its generated resources. It refuses non-loopback hosts and `NODE_ENV=production`; a loopback address alone does **not** prove a server/SSH tunnel is disposable. Never run it against production or use normal development data as a fixture.

```bash
npx tsx scripts/communications-p0-isolation-check.ts --run --check-notification-ids
```

Expected current result: exit **0** for focused assertions only. The notification SQL applies only inside the generated database. CI's database job uses this form with its PostgreSQL 16 service.

```bash
npx tsx scripts/communications-p0-isolation-check.ts --run --check-notification-ids --audit-boundaries
```

Expected current result: activated expanded mode exit **0 / NO_BLOCKERS_IN_TESTED_BOUNDARIES**, historical producer **2 for B07 only**. Exit **1** is setup/assertion/runtime failure. The focused CI-equivalent command remains exit **0** and now includes default B10/B11/B12/B13/B14/B15/B16/B17/B18/B19/B20/A04 native proof. All B08/B09-A/B/C/D and earlier controls remain; never remove findings to make CI green. These results do not certify future service roles or P0 release.

Latest B14/A04 evidence: `/tmp/comm-p0-b14-{before,focused,fast,unit,types,lint,ci,after,historical}.log`, native `-run` logs and scanner JSON. Before audit **2 / B14 only**, final default/ID-only **0**, historical **2 / B07 only**. [Durable scenarios and contract](B14_API_KEY_ROTATION_CONTRACT.md) replace dependence on /tmp. Final generated databases/roles **0:0**, private clusters stopped/removed; record fixture corrections/limits in P0-26.

Historical B13 evidence: `/tmp/comm-p0-b13-{before,focused,final-focused,fast,unit,types,lint,ci,after,historical}.log`, native `-run` logs and scanner JSON. Initial expanded audit **2 / B13**; final focused/ID-only audit **0**, historical **2 / B07 only**. The new default [native scenarios](../../scripts/lib/scim-mutation-check.ts) and [contract](B13_SCIM_MUTATION_CONTRACT.md) are durable. Generated databases/roles **0:0**, private clusters stopped/removed; failed fixture-driver attempts and limits are in P0-25.

Historical B12 evidence: `/tmp/comm-p0-b12-{before,focused,unit,types,lint,final-lint,ci,after,historical}.log` and native `-run` logs. Before expanded audit reproduced B12; final ID-only audit has no findings in tested boundaries, historical producer B07 only. New default handler/scope checks and [contract](B12_DELEGATED_API_KEY_CONTRACT.md) are durable. Generated DBs/roles **0:0**, private clusters stopped/removed.

Historical B10 evidence: `/tmp/comm-p0-b10-{focused,context,unit,types,lint,ci,after,historical}.log` and native `-run` logs. Default native worker proof and [contract](B10_COMMUNICATION_WORKER_CONTRACT.md) are durable. Generated DBs/roles **0:0**, clusters stopped/removed. No provider called.

Historical B11 evidence: `/tmp/comm-p0-b11-{before,unit,focused,types,lint,ci,after,historical}.log` and native `-run` logs; actual sources/checks/contracts are durable. Initial before-audit reproduced B10/B11; final audit retains B10 only (historical adds B07). Generated DBs/roles **0:0**, clusters stopped/removed.
Historical B09-D evidence: `/tmp/comm-p0-b09d-{unit,types,lint,ci,after,historical}.log` and native `-run` logs; source/native checks and contract are durable. All generated DBs/roles are **0:0**, clusters stopped/removed.
Historical B09-C evidence: `/tmp/comm-p0-b09c-{unit,focused,types,lint,ci,after,historical}.log` and native `-run` logs; bootstrap proof and remaining emergency reproduction are durable source. Generated resources removed.

Historical B09-B evidence: `/tmp/comm-p0-b09b-{unit,focused,types,lint,ci,after,historical}.log` and native `-run` logs; actual provisioning and remaining bootstrap probes are durable source. Generated DBs/roles and private clusters removed.

Historical B09-A evidence: `/tmp/comm-p0-b09-{unit,focused,types,lint,ci,after,historical}.log` and native `-run` logs; default module proof and remaining provisioning reproduction are durable source. Generated DBs/roles and private clusters removed.

Historical B08 evidence: `/tmp/comm-p0-b08-{unit,types,lint,ci,after,historical}.log` and native `-run` logs. Native password checks run by default; all generated resources removed. Initial auth-policy fixture needed UPDATE/tenant/token permissions for its newly locked weak-password check; corrected and rerun.

Historical P0-16 evidence: `/tmp/comm-p0-permissions-{types,lint,ci,after,historical}.log` and native `-run` logs. Source/caller and schema inventories plus B08/B09 controls are durable in the new matrix/probes; no application change. All generated resources removed.

Historical B06 evidence: `/tmp/comm-p0-b06-full-unit.log`, `-types.log`, `-lint.log`, `-ci.log`, `-after.log`, `-historical.log`; default function permission checks verify all nine helpers plus group-chain/temp/guard behavior. Initial native run needed fixture-only schema USAGE for its grantor group; corrected before final passes.

Historical B05 evidence: `/tmp/comm-p0-b05-full-unit.log`, `-types.log`, `-lint.log`, `-touched-lint.log`, `-ci.log`, `-after.log`; default `module-trial-check.ts` verifies actual headless execution and locked races. No new migration or normal-dev/VPS change.

Historical A03 evidence: `/tmp/comm-p0-a03-full-unit.log`, `-types.log`, `-lint.log`, `-ci.log`, `-after.log`. Query-plan fixture: 20,000 unrelated rows, partial due index used; activated run 8.103 ms before / 0.172 ms after. This is local plan evidence, not production capacity.

Historical B02 temporary evidence: `/tmp/comm-p0-b02-full-unit.log`, `/tmp/comm-p0-b02-types.log`, `/tmp/comm-p0-b02-lint.log`, `/tmp/comm-p0-b02-build.log`, `/tmp/comm-p0-b02-ci.log`, `/tmp/comm-p0-b02-after.log`, `/tmp/comm-p0-b02-historical-producer.log`. Earlier evidence remains in specialist records. Temporary files may disappear and are not handoff dependencies. The repository harness, scenarios and dated results are durable; promote actual release evidence into protected durable storage when producing a release.

## 8. P0 exit and later-phase dependencies

Continue reviewable local P0 fixes before treating the service as safe to activate. The remaining P0 checklist includes:

**Seven open work groups as of P0-27.** The table explains the unchecked checklist below; it is not a second independent backlog. Do not count completed implementation slices or D01–D23/T01–T30 as remaining-task totals.

| Group | Work and dependency | Required completion evidence |
|---|---|---|
| 1. Remaining runtime boundaries | Key administration (B15) and communication producers (B16/B17) done. System-started automations (B18/B19) and voice knowledge scope (B20) done; Group 1's named items are complete. Remaining in this group: full IdP/ingress, platform-wide audit and broader credential-transition coverage, mostly tied to Group 2's design. Use the [permission matrix](SYSTEM_CALLER_PERMISSION_MATRIX.md) to bound each review | Real positive/negative, atomicity and relevant concurrent controls with both runtime modes; remaining full-flow limitations explicit. Any platform-wide audit-domain change needs its own design decision |
| 2. Least-privilege service access | **Design approved (P0-33); fixture role test and signing module done (P0-34)**: [G2 design](G2_SERVICE_PRINCIPAL_DESIGN.md). Remaining: P1 `comm` migrations/routes, and the `crm_app` hardening release (before go-live) with the PUBLIC TEMP revoke. Specify actual CRM/service/migration/admin identities, table/function rights and narrow internal operations; [matrix](SYSTEM_CALLER_PERMISSION_MATRIX.md), [function plan](B06_FUNCTION_PERMISSION_PLAN.md) | Approved concrete identity/operation/grant design, isolated allowed/denied SQL/endpoint tests and compatibility proof. No owner credentials or blanket RLS switch for the future service |
| 3. Release artifact and regressions | Recheck the final source set, migration ledger/compatibility, supported clean installation, fresh build, immutable image and remote CI | Results tied to the exact final commit/image, relevant full DB/API regressions and reviewed migration sequencing. Earlier local unit/native success does not substitute for this |
| 4. Capacity and deployment isolation | Establish bounded pools, queues, Redis policy, resource headroom and independent deploy/rollback on the shared host | Representative measurements, agreed budgets and deployment/rollback evidence preserving CRM/website behavior; a one-time resource snapshot is insufficient |
| 5. Secrets and storage contracts | Resolve credential references/rotation, private S3-compatible adapter, scanning/quarantine, signed access, retention and quotas using existing CRM abstractions | Concrete contracts plus relevant implementation/integration evidence when required for the affected release; no placeholder adapter counted as working storage/scanning. Ask for genuine provider/policy decisions when needed |
| 6. Protected backup and recovery | Establish a protected baseline/off-host backup and isolated DB/roles/files/keys/application recovery; demo-only data does not waive release safety | Repeatable restore and compatible application rollback with protected key handling. Existing same-cluster generated-demo restore is partial evidence only |
| 7. Notification release gate | Keep [compatible-reader-first rollout](NOTIFICATION_ID_ROLLOUT.md) separate from producer activation | Actual compatible reader/image, trigger, scoped browser/reconnect and rollback evidence during separately approved rollout; local ID-only fixture success is not production activation |

Groups 1–2 can progress through further local engineering/design; later groups also need environment, operator or approved provider inputs. No blanket approval for those external actions follows from this list. All groups remain open until their stated evidence is collected and reviewed.

- [x] Resolve B01 policy-read failure locally with positive/negative unit and real-database tests; retain scoped ordinary policy reads.
- [x] Resolve B02 tested user-management context/seat paths locally; retain existing caller authorization, transaction client and real audit actor/source.
- [x] Resolve the tested B04 alert reproduction via approved A03; preserve broader caller/credential gates.
- [x] Resolve tested B05 headless trial discovery/locked races locally; retain D23 inline dispatch and future-service gates.
- [x] Resolve tested B06 nine-function permissions and callable-definer guard locally.
- [x] Refresh explicit system/pre-auth/platform/worker source inventory, fixture object catalog and proposed principal/object/internal-operation matrix; reproduce B08/B09 with positive/negative controls.
- [x] Remediate B08 tested password mutations locally; retain native handler/transaction/concurrency and legacy/platform controls.
- [x] Implement/test B09-A module/flag/access-decision authority, scope and atomicity locally.
- [x] Implement/test B09-B tenant provisioning authority, scope, seeds, policy and rollback locally.
- [x] Implement/test B09-C fixed one-time bootstrap and global policy/rollback locally.
- [x] Remediate/test B09-D emergency controls locally, including authority, scope, lifetime races, notices, dry run, restore and CLI.
- [x] Remediate/test B11 exact inbound HMAC credential/scope and encrypted test signing locally; retain full capture/ingress limits.
- [x] Remediate/test the measured B10 communications worker/report scope, deferral/lease and atomic local status/event/recipient boundaries.
- [x] Remediate/test measured B12 API-key proof/policy/request scope and SCIM preparation/handler boundaries locally.
- [x] Remediate/test measured B13 SCIM user/group/default mapping/session/log/audit atomicity and actor attribution locally.
- [x] Fix/test B14 concurrent secret rotation and A04 requester-completed approval with required audit/replay/late-authority controls locally.
- [x] Remediate/test measured B15 key create/edit/revoke validation, saved authority after lock, required redacted audit, idempotent revoke and revoked-key refusal locally.
- [x] Remediate/test measured B16 campaign save scope/references/atomicity and queue-time ownership, and B17 system-originated messages (survey, worker fallback, inbound case + ack) locally.
- [x] Remediate/test measured B18 system-started automation attribution and B19 add-opportunity stage locally.
- [x] Remediate/test measured B20 voice-bot knowledge indexing scope/overlap locally (last literal null-context transaction).
- [ ] Wider worker effects; full IdP/ingress, platform-wide audit and broader credential transition remain open.
- [ ] Specify/test service-required least-privilege credentials and table/function grants separately from CRM owner/migration/admin roles; no global RLS flip yet.
- [ ] Obtain final reviewed source/image provenance, migration compatibility and green remote CI/full relevant regression evidence. Native PG16 tests are useful, not remote CI or Docker proof.
- [ ] Finish representative capacity/pool/Redis/queue budgets and website-independent deployment/rollback evidence.
- [ ] Review secret-reference/rotation, private object storage/scanner and retention contracts. Existing unconfigured adapters/placeholders are not completed storage/scanning.
- [ ] Obtain protected production baseline/off-host backup and demonstrate required DB/roles/files/keys/application recovery. The generated-demo rehearsal is only partial evidence.
- [ ] Keep the two-step notification release gate explicit; B07 fixture success is not a production cutover.

The [main phase checklist](../COMMUNICATIONS_PHASE_0_AUDIT.md#6-dependency-aware-phased-checklist) and [traceability](TRACEABILITY.md) own P1–P6 scope. Later inputs include AWS/SES account, region, quotas/production access and separated IAM; tenant domains/test recipients/consent; approved credit/pricing/currency/settlement policies; storage/scanner/retention; approval and tracking defaults; campaign forecasts/time-zone policies; official WhatsApp account/version/capability proof. Ask only the next decision needed for the affected phase, not all of these again during P0.

## 9. Keep the records current

At the end of every meaningful Communications slice, including a failed verification or handoff:

1. Refresh this document's date, current state, next action, remaining blockers and applicable command expectations.
2. Append a dated entry to [PROGRESS.md](PROGRESS.md): request/scope, requirement/finding IDs, paths changed, exact checks/results, evidence limits, migration/activation/deployment state and next task.
3. Update the relevant implementation/review/runbook and affected traceability rows. Keep original audit observations labeled as historical; do not rewrite them as if they were current tests.
4. Record approvals only when actually received. Keep **implemented**, **tested**, **applied to a fixture**, **applied to normal dev**, **deployed** and **activated in production** separate.
5. Never claim later requirements or release readiness from passing unit tests, mocked provider success, a clean Git checkout or an empty/demo database. Record failed or unrun checks and their practical limits.
6. Do not store API keys, connection strings/passwords, private notification contents or actual customer data in handoff/evidence. Do not create background automation to update docs; update them as part of the work.
7. Keep [NEXT_AGENT_PROMPT.md](NEXT_AGENT_PROMPT.md) aligned with the latest completed slice, next task and approval boundaries. After this documentation entry, use **P0-39** for the next progress entry unless another agent has already appended it; verify the log first. Do not renumber historical entries or present documentation work as new implementation/testing.

### Starter brief for a new agent

Use the full [ready-to-copy continuation prompt](NEXT_AGENT_PROMPT.md). It includes the current snapshot, ordered reading, acceptance criteria, supported verification path and instructions for keeping these records current. The prompt authorizes no deployment and does not replace the approved specification.
