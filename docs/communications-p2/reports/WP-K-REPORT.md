# P2 WP-K: sent-content snapshot (report)

Date: 13 December 2026. State: **implemented locally and locally tested**, with fixtures only. Migration 0185 has been applied only to a disposable PostgreSQL 16 cluster, which was removed afterwards. It is not applied to the dev database and not deployed. The retention job is **not registered** (see §4). Nothing touched AWS, real S3, the VPS or Docker, and there were no git writes.

Inputs used: P2_PLAN §5 WP-K, §7.7, §8 (M2-6, snapshot part) and §10 (D07 part, D11, D13 via WP-L, T10); LEDGER Q13 (private S3 app-files storage through the CRM storage abstraction, per-tenant prefix, hash in PostgreSQL, CRM retention job) and input I7 (**2 years**). Also the spec: §9 (no auth content, historical content, not a re-render), §10 (modal, explicit "unavailable" state) and §17 (private, encrypted, keys are not authorization, scanning before attachments).

## 1. What was built

| Path | What |
|---|---|
| `migrations/0185_communication_sent_snapshots.sql` | `"CommunicationSentSnapshot"` metadata table, guard triggers, forced RLS and explicit grants |
| `src/lib/communication-snapshots/format.ts` | Pure code: input validation, canonical JSON document, SHA-256, storage key, attachment gate, viewer copy, stable error codes |
| `src/lib/server/comm-sent-snapshots.ts` | `writeSentSnapshot`, `readSentSnapshotForDispatch`, `readSentSnapshot` (viewer API), `processSentSnapshotRetention`, `expireTenantSentSnapshots`, the PostgreSQL repository and the storage adapter |
| `tests/comm-sent-snapshot.test.ts` | 20 unit tests, using an in-memory repository and a fake storage driver |
| `scripts/comm-sent-snapshot-smoke.ts` | Native check on a disposable PG16 cluster with the local storage driver, in both RLS modes |

### Stored object
One object per message at `tenants/<tenantId>/comm-snapshots/<yyyy>/<mm>/<snapshotId>.enc`, using the UTC month of creation. Since the owner's 13 December decision (§7), the object is the G5 v2 seal of the canonical JSON document, never the JSON itself. The id is 24 random base64url characters. The object holds:
- the format and version;
- tenantId and messageRef;
- channel `EMAIL` and the category;
- subject, html and text;
- headers: `from`, `to`, `cc`, `bcc`, `replyTo`, and the exact `listUnsubscribe` and `listUnsubscribePost` values;
- a compliance manifest: footer HTML and text, unsubscribe method `ONE_CLICK`/`LINK`/`NONE`, postal address, sender identity, sending domain, consent basis, policy version;
- the template id and version;
- `attachments: []`.

The key order is fixed. Nothing that changes per attempt (row id, render time, actor) is in the document. A retry of the same message therefore produces the same bytes and the same hash.

Validation:
- Header values may not contain CR, LF or NUL.
- One-click needs both List-Unsubscribe headers. MARKETING may not use `NONE`.
- The `AUTHENTICATION` category is refused (`SNAPSHOT_CATEGORY_NOT_ALLOWED`; spec §9 and §17).
- The whole document is capped at 2 MiB.

### Metadata row (0185)
Fields: id, tenantId, messageRef, category, linked record (LEAD/OPPORTUNITY), storageKey, storageDriver, sha256, byteSize, `contentEncryption` (`G5_V2` only, §7), `contentKeyId` (G5 master-key id, §7), `attachmentCount` (CHECK = 0), state, createdBy, createdAt, storedAt, expiresAt (= createdAt + interval '2 years'), the delete claim fields and lastErrorCode.

Constraints and indexes:
- Unique `(tenantId, messageRef)`: this is the idempotency key.
- The key layout CHECK ties the key to the row's own tenant prefix and id.
- Three partial indexes serve the retention scans.

Guards:
- A trigger keeps the stored facts immutable.
- State only moves forward: PENDING→STORED|DELETING, STORED→DELETING, DELETING→DELETED. A stale claim may be re-claimed.
- expiresAt may only move earlier.
- DELETE is allowed only for DELETED rows. TRUNCATE is refused.
- The triggers are `ENABLE ALWAYS`. Functions are SECURITY INVOKER with a fixed search_path and no PUBLIC EXECUTE.

**No foreign key to `Tenant`, on purpose.** A cascade would remove rows while their objects stay in S3. With no FK, rows outlive workspace removal and the retention job still deletes the objects. `expireTenantSentSnapshots(tenantId)` brings a workspace's expiry forward to now for offboarding or an erase.

Row security:
- RLS is **enabled and forced**, with the `tenant_scope` policy on `app.tenant_id` (0143 shape). This follows plan §8. It differs from 0173, which is enabled but not forced. FORCE affects only the migration owner, which never reads the table at runtime. The app login has BYPASSRLS (D5).
- Grants: `revoke all … from public`, and an explicit `grant select, insert, update … to crm_app` when that role exists. The runner's blanket grant also gives crm_app DELETE, which the trigger limits to DELETED rows.
- **No grant to `comm_service`.**

## 2. Encryption at rest: findings and advice

> **Superseded in part by §7.** The owner decided on 13 December that snapshots are encrypted in the app before upload. The bucket facts below still hold, and SSE-S3 stays as the bucket default underneath.

Bucket facts are taken from the records (PROGRESS P0-40); they were not re-read from AWS. The app-files bucket `unnatify-crm-files-433464105528`:
- uses SSE-S3 (bucket default);
- has versioning on, with old versions expiring after 30 days;
- is TLS-only, with public access blocked.

The IAM user `unnatify-crm-app-files` has put/get/delete on objects and list on the bucket.

The code (`s3-storage.ts`):
- sets SSE explicitly on every PUT (AES256, or `aws:kms` when `FILE_STORAGE_S3_KMS_KEY_ID` is set);
- sends a SHA-256 checksum, which S3 verifies;
- uses no ACL;
- **never creates presigned links**: reads stream through CRM routes.

So snapshot objects are private and encrypted by S3. Snapshots go through `writePrivateFile`, which keeps all of these properties.

**Application-level encryption is advisable before customer go-live.** Snapshots gather 2 years of personal content (recipient addresses and personalised bodies) for every workspace in one prefix tree. With SSE-S3:
- anyone holding the app-files key, or any bucket read path, gets plaintext for all tenants;
- decryption is not separately auditable.

Options, cheapest first:
1. **SSE-KMS with a dedicated key.** Set `FILE_STORAGE_S3_KMS_KEY_ID`. The key policy allows decrypt only to the app-files user, and decrypts are logged in CloudTrail. This needs no code change. It needs an AWS approval and `kms:GenerateDataKey`/`kms:Decrypt` on the IAM user.
2. **Envelope encryption with the G5 keyring.** A v2 seal under a new purpose such as `comm_snapshot`, with AAD = tenantId + snapshotId. This gives per-tenant cryptographic separation, so an object copied to another key cannot be opened. It needs:
   - a new `contentEncryption` value in a later migration (the column is reserved for this);
   - a decision on whether the SHA-256 covers the plaintext or the ciphertext. I recommend plaintext for T10 and ciphertext for the transport check.

Versioning effect: a retention delete leaves a delete marker. The bytes are physically removed by the 30-day noncurrent-version rule, so the effective retention is **2 years plus up to 30 days**. The same applies to an erase.

## 3. WP-J call contract

```ts
import { assertNoAttachments, SnapshotError } from "@/lib/communication-snapshots/format";
import { writeSentSnapshot, readSentSnapshotForDispatch } from "@/lib/server/comm-sent-snapshots";
```

**1. At intent time** (`POST /api/communications/messages`), call `assertNoAttachments(body.attachments)`. It throws `SnapshotError("ATTACHMENTS_DISABLED")`; map that to a 4xx before anything is queued.

**2. At claim, after the final render and before handing the payload to the service,** call:
```ts
const snap = await writeSentSnapshot({
  tenantId, messageRef: outbox.id,
  category,                         // SYSTEM | TRANSACTIONAL | BUSINESS_COMMUNICATION | MARKETING
  record: { entityType: "LEAD" | "OPPORTUNITY", entityId } | null,
  subject, html, text,
  headers: { from, to, cc, bcc, replyTo, listUnsubscribe, listUnsubscribePost },
  compliance: { unsubscribe, footerHtml, footerText, postalAddress, senderIdentityId, sendingDomain, consentBasis, policyVersion },
  template: { templateId, versionId } | null,
  attachments: [],                  // anything else -> ATTACHMENTS_DISABLED
  createdBy: userId | null,
});
// -> { snapshotId, messageRef, storageKey, sha256, byteSize, createdAt, expiresAt, created }
```

Rules for the call:
- Call it **outside** any open transaction: it does storage I/O and runs two short transactions of its own (insert PENDING, then mark STORED).
- With `ENFORCE_TENANT_RLS=true`, those transactions use the restricted runtime login, so `TENANT_DATABASE_URL` must be set.
- Then, in WP-J's own outbox transaction, store `snapshotId` and `sha256` on the outbox row. The M2-6 outbox content-reference columns are WP-J's migration; WP-K did not alter `CommunicationOutbox`.
- Send the document's exact subject, html, text and headers.

Outcomes:
- **Same message, same bytes:** returns the existing snapshot with `created:false`. An interrupted earlier attempt is completed with the same key.
- **Same message, different bytes** (for example, the template was edited between attempts): `SNAPSHOT_CONFLICT`. On a retry, WP-J must call `readSentSnapshotForDispatch({ tenantId, messageRef })`, which returns the hash-verified `{ snapshotId, sha256, document }`, and send that, never a re-render.
- Other codes: `SNAPSHOT_INVALID`, `SNAPSHOT_TOO_LARGE`, `SNAPSHOT_CATEGORY_NOT_ALLOWED`, `UNSUBSCRIBE_REQUIRED`, `SNAPSHOT_STORAGE_FAILED` (retryable), `SNAPSHOT_EXPIRED`, `SNAPSHOT_NOT_FOUND`, `SNAPSHOT_INTEGRITY_FAILED`, `TENANT_CONTEXT_REQUIRED`.
- Platform authentication mail is never snapshotted.

**3. Viewer API for WP-L:** `readSentSnapshot(user, { snapshotId } | { messageRef })`.

What it does:
- It is tenant-scoped: another workspace's snapshot returns `SNAPSHOT_NOT_FOUND`, the same as a missing one.
- **Who may open a snapshot:**
  - Tenant Admins, or a Super Admin impersonating inside the workspace, may open any snapshot in the workspace.
  - Everyone else needs the `activities` module (read) and must be able to see the linked lead or opportunity.
  - A snapshot with no linked record is admin-only.
- It verifies the SHA-256 and the size, and checks that the owner recorded inside the object matches.
- Every outcome is audited in `AuditLog` (action `COMMUNICATION_SNAPSHOT_VIEWED`, entity `COMMUNICATION_SENT_SNAPSHOT`, `after.outcome`).

What it returns:
- `{ available: true, content }`, or
- `{ available: false, reason: EXPIRED | PENDING | MISSING | INTEGRITY_FAILED | DECRYPT_FAILED }`. This is the explicit unavailable state; it never returns content that failed the hash.

`content` is a **viewer copy**:
- List-Unsubscribe targets are replaced by `#unsubscribe-link-removed` in the header, HTML, text and footer, because they carry the recipient's signed preference token;
- BCC is shown only to admins.

What WP-L must still do: the HTML is **not sanitised here**. WP-L must render it in a sandboxed frame with no scripts, forms or top navigation and with remote content blocked (E14). There is no HTTP route yet; WP-L adds it with `Cache-Control: no-store`.

## 4. Retention job: registry entry for the coordinator (not registered)

`src/lib/server/job-registry.ts`, in the operational entries:
```ts
  // Communications P2 WP-K: deletes expired (2 years, input I7) and abandoned sent-content snapshots, in batches.
  "communications.snapshotRetention": {
    name: "communications.snapshotRetention",
    queueClass: "operational",
    isRecurring: true,
    repeatMs: 60 * 60 * 1000,
    isTenantScoped: false,
    description: "Deletes expired sent-content snapshot objects from private storage and marks their rows DELETED (Communications P2 WP-K).",
  },
```

`scripts/worker.ts`, in the processor map next to `"exports.processExpiry"`:
```ts
import { processSentSnapshotRetention } from "../src/lib/server/comm-sent-snapshots";
// ...
  "communications.snapshotRetention": () => processSentSnapshotRetention({ batchSize: 200, maxBatches: 5 }),
```

Behaviour of each run:
1. It claims rows with one `UPDATE … FOR UPDATE SKIP LOCKED` on the owner pool, like the other cross-tenant expiry jobs. It takes:
   - STORED rows past `expiresAt`;
   - PENDING rows that are expired or older than 1 hour;
   - DELETING claims older than 15 minutes.
2. It deletes each object through the storage abstraction. A missing object counts as success.
3. It marks the row DELETED.

A failed delete stays DELETING with `lastErrorCode = STORAGE_DELETE_FAILED` and is retried after 15 minutes. Runs are idempotent and safe to run concurrently. The function returns `{ claimed, deleted, failed, batches }`.

## 5. Evidence

All logs are in `/private/tmp/claude-502/-Users-arjunh-Documents-crm/6ca1a686-6231-40d6-b1cd-827aaf09fe43/scratchpad/wpk-logs/` (files `wpk-*.log`).

| Check | Result |
|---|---|
| `npx vitest run tests/comm-sent-snapshot.test.ts tests/log-redaction-guard.test.ts` | 2 files, 24 tests pass (20 WP-K) |
| Related: `check-migrations-applied`, `migration-upgrade`, `file-storage`, `db-migrate-runner` | 4 files, 31 tests pass |
| `npx eslint` on the 4 changed files | clean |
| `npm run lint:crm` | clean (exit 0) |
| `npm run env:check` | pass (no new settings) |
| `npx tsc --noEmit -p .` | **2 errors, both in other agents' in-progress files, none in WP-K files:** `src/lib/server/comm-preferences.ts:645` (WP-H) and `tests/communications-service/provisioning-adapter.test.ts:20` (WP-F) |
| Native `scripts/comm-sent-snapshot-smoke.ts` | **PASS**, details below |

What the unit tests cover:
- canonical bytes;
- the attachment refusal (no upload, no row);
- AUTHENTICATION, header injection, unsubscribe rules and oversize;
- key layout and path tricks;
- 2-year expiry;
- idempotency (one upload) and completion of a PENDING attempt;
- conflict on different content, and the dispatch read;
- a lying checksum;
- the retention race;
- hash mismatch and a missing object detected and not served;
- tenant isolation;
- non-admin record check, BCC hidden and record-less snapshots admin-only;
- the expired unavailable state;
- batched retention, maxBatches continuation, failed-delete retry, abandoned PENDING and workspace erase;
- static checks on 0185.

**Native check setup.** A disposable PG16.14 cluster:
- created at `…/scratchpad/wpk-pg` with `unix_socket_directories=''`, 127.0.0.1:55600 and SCRAM;
- the script refuses ports outside 55600–55609, non-loopback hosts and pre-existing `crm_*` roles.

**Migration path:**
1. Migrations below 0185 (including other agents' 0180–0183, which applied cleanly) were bootstrapped by a superuser `crm_app` with `BASE_SCHEMA_SQL_PATH=db-bootstrap/base-schema.sql node scripts/db-migrate-local.js`. Every URL was built and asserted (loopback, the generated database, the expected login).
2. The database was hardened with `harden-db-roles.sql` using production role names (in the disposable cluster).
3. **0185 was applied with `--upgrade` as the non-superuser `crm_owner`** (no CREATEROLE, no BYPASSRLS). The database stayed HARDENED, and a rerun skipped 0185.

**Schema checks:**
- forced RLS and ownership;
- the explicit crm_app grant and nothing for PUBLIC (from the ACL);
- every constraint and trigger guard;
- rows survive workspace removal;
- function hardening.

**RLS checks** through a generated NOBYPASSRLS runtime login with the grants from `db-setup-tenant-role-local.js`:
- only its own workspace is visible;
- no tenant shows nothing;
- a foreign insert is refused and a foreign update touches 0 rows;
- the owner sees nothing (FORCE).

**Service checks with the local storage driver,** in both `ENFORCE_TENANT_RLS=false` and `true`:
- In `true` mode, revoking the runtime login's INSERT makes the write fail, which proves tenant work runs on that login.
- Write, idempotent rewrite, conflict and attachment refusal.
- The same messageRef in another tenant is a separate snapshot.
- The admin read writes a real `AuditLog` row; cross-tenant reads return NOT_FOUND.
- A tampered file is reported as INTEGRITY_FAILED, for both the viewer and the dispatch read.
- An expired snapshot shows as unavailable before the job runs.
- Retention in batches of 2 deleted the files and marked the rows, and kept the live file; a rerun was a no-op; the workspace erase was scoped to one workspace.
- No file was left behind.

Cleanup: generated databases and roles 0:0. The cluster was stopped and its directory, password file and scratch files removed.

Not run: the full vitest suite, `typecheck:comm` / `test:comm` (no service code changed), real S3 (forbidden), and any HTTP or UI path (none built).

## 6. Deviations and decisions for the coordinator

1. **Retention is 2 years** (input I7), not the 1 year in plan §7.7.
2. **The stored bytes include the real one-click unsubscribe URL.** Plan §7.7 says the service sends exactly the snapshot bytes. Spec §17 says not to store raw sensitive URLs in archives. I kept the exact bytes and neutralised the URL in the viewer copy. If the owner prefers a redacted archive, the send payload and the archive must become two artifacts, and the hash then covers the archive only.
3. **No FK to `Tenant`** (see §1), and **forced RLS** (plan §8, unlike 0173).
4. **Outbox link columns (M2-6) are left to WP-J.** WP-K did not alter `CommunicationOutbox`, which is shared with the legacy B10 path.
5. **Permission model for the viewer:** admin, or the `activities` module plus record visibility. There is no per-action permission registry; this follows `record-feed.ts`. BCC is admin-only. WP-L may tighten field masking.
6. **Restricted-login release (B2-6) grants needed for the new table:**
   - `crm_app`: SELECT, INSERT, UPDATE (granted in 0185) and DELETE (from the runner's blanket grant, limited by the trigger).
   - The tenant runtime login: re-run `db-setup-tenant-role-local.js`.
   - `comm_service`: none.
7. Attachments stay off three ways: `assertNoAttachments`, the document gate and `attachmentCount = 0` in the database. Group 5 (scanner and quarantine) must exist before any of them is relaxed, and relaxing the database one needs a migration.

LEDGER and HANDOFF were not edited (off-limits for this agent). The coordinator should append the outcome.

## 7. Encryption in the app before upload (owner decision, 13 December)

State: implemented locally and tested with fixtures only, like the rest of WP-K. Nothing touched AWS, real S3 or the dev database.

### What happens now
- **Write.** `writeSentSnapshot` builds the canonical JSON bytes, as before, and computes their SHA-256 and size. The row records the **plaintext** hash and size, so idempotency and `SNAPSHOT_CONFLICT` behave exactly as before. Then it seals the text with the G5 keyring and hands only the sealed text to `writePrivateFile`. SSE-S3 still applies underneath.
- **Format: G5 `v2`, always.** Each object gets a fresh 32-byte data key, wrapped by the keyring's `current` master key.
  - Purpose: `comm_snapshot.content`. I did not use `comm.sent_snapshot`: registering a `comm` prefix made the registry source-scan flag WP-H's unregistered `"comm.preference_token"` label.
  - AAD: `crm-secret.v2.<keyId>.comm_snapshot.content.t:<tenantId>.b:<base64url(messageRef)>`. That is the G5 workspace scope plus a new optional **binding** for the message id.
  - It is v2 regardless of `SECRET_WRITE_FORMAT`. That setting defaults to v1 only so that older images can still read during the G5 rollout, and no older image ever reads snapshots.
- **Row.** `contentEncryption = 'G5_V2'` is the only value the CHECK allows, so nothing unsealed is ever recorded. `contentKeyId` names the master key in use; it is the only stored fact the guard trigger lets change, for the rewrap.
- **Read.** `readSentSnapshot` and `readSentSnapshotForDispatch` open the object with the row's own workspace and message, then check the plaintext size and SHA-256, then the owner fields inside the document. These all fail closed:
  - another workspace's or another message's object (wrong AAD);
  - a flipped byte;
  - a plaintext object or a v1-sealed object (v2 only, never downgraded);
  - a retired or wrong key.

  The viewer gets `{ available: false, reason: "DECRYPT_FAILED" }`. Dispatch gets `SNAPSHOT_INTEGRITY_FAILED` with detail `DECRYPT_FAILED`. A validly sealed object whose plaintext doesn't match the row hash gives `INTEGRITY_FAILED`. Every open is recorded by G5: a `DECRYPT_USE` hourly count, or a `DECRYPT_FAILED` row plus a platform alert. The reference is `credref:comm_sent_snapshot:<snapshotId>`.
- **What "per-workspace keys" means here.** Each object has its own data key, and the AAD cryptographically binds it to its workspace and message. The master key (KEK) is the platform's G5 key, not a separate key per workspace. Deriving a per-workspace KEK was not requested, and it would break G5 rewrap and rotation compatibility. If the owner wants it, it is a G5 change.

### Rewrap: registered as a G5 location, not lazy
**Choice:** register snapshots as a G5 rewrap location.

**Reason:** G5 §3.2 relies on lazy re-encryption *on write* plus the rewrap job for everything else, and §3.4 retires an old master key 31 days after a clean rewrap dry run. Snapshots are immutable and never rewritten by the app. Lazy re-encryption would therefore leave them under the old key for up to 2 years and block retiring it. So they are rewrapped.

How it is wired:
- `secret-locations.ts` has a new purpose `comm_snapshot.content`, location `comm_sent_snapshot`, and a new shape `{ kind: "object-store", keyIdColumn: "contentKeyId" }`.
- `secret-rewrap.ts` sends object-store locations to their owner through `OBJECT_STORE_REWRAPPERS`, which points to `rewrapSentSnapshots`. As a result, `scripts/secrets-rewrap.ts --dry-run / --apply [--tenant=]` and `scripts/secrets-keycheck.ts retire <keyId>` (which sums `values[keyId]`) include snapshots with no change to either script.
- **Dry run:** counts live rows (STORED and PENDING) per `contentKeyId`, without reading objects.
- **Apply:** works through STORED rows under another key in keyset batches. For each row it:
  1. opens the object with the same context, writing no access-log row (the job reports counts);
  2. checks the plaintext hash;
  3. re-seals under the current key and writes over the same key;
  4. compare-and-swaps `contentKeyId`.

  An object already under the current key (a run that stopped after the upload) only gets the swap. Anything it can't open or verify is reported and never overwritten. If retention took the row meanwhile, it removes the object it just wrote. PENDING rows under an old key are not moved; retention removes them within an hour.
- **S3 versioning:** the replaced version, sealed under the old key, stays 30 days. Retiring the old key 31 days after the clean dry run, as G5 §3.4 step 5 says, therefore still holds.

### G5 core changes (small, additive)
In `src/lib/server/secret-encryption.ts`:
- `SecretContext.binding?`: base64url only, appended to the AAD as `.b:<binding>`. Values sealed without a binding are byte-for-byte unchanged.
- `sealSecretV2`: always v2 under the current key.
- `openSecretV2`: refuses anything that is not v2, recorded like any failure.
- `v2KeyIdOf`.

Also changed: `secret-locations.ts` (the purpose, the location and the `object-store` shape) and `secret-rewrap.ts` (the delegation, plus an `object-store` guard in `processValue`). `secret-key-check.ts` needed no change: it skips that shape.

### Migration 0185 changes
I edited 0185 in place. It is unapplied everywhere except the disposable clusters, which I removed.
- `contentEncryption text not null default 'G5_V2' check (= 'G5_V2')`.
- New column `contentKeyId text not null check (~ '^[a-z0-9]{2,16}$')`.
- The key layout CHECK now requires `.enc`.
- `byteSize` is the plaintext size.

### Evidence
Logs are `wpk-enc-*.log` in the scratchpad `wpk-logs/` folder.

| Check | Result |
|---|---|
| `tests/comm-sent-snapshot.test.ts` | **26 tests pass** (6 new) |
| G5 suites (`secret-locations-registry`, `secret-encryption`, `secret-access`, `secret-key-check`, `secret-keyring`, `secret-at-rest-helpers`), `log-redaction-guard`, `deploy-script`, `file-storage`, `check-migrations-applied`, `migration-upgrade` | 12 files, **148 tests pass** |
| eslint (changed TS files) | clean |
| `npm run lint:crm` | clean |
| `npm run env:check` | pass (no new setting) |
| `npx tsc --noEmit -p .` | **exit 2, only in another agent's in-progress file:** `src/lib/server/communication-campaigns.ts` (P3, 2 errors). An earlier run also hit syntax errors in their in-progress `src/lib/communication-templates/*`. A scoped typecheck of every WP-K and G5 file I touched, plus `secrets-rewrap.ts`, `secrets-keycheck.ts` and `secret-key-check.ts`, passes with exit 0. |
| Native `scripts/comm-sent-snapshot-smoke.ts`, disposable PG16.14, 127.0.0.1:55600, `unix_socket_directories=''`, local storage driver, explicit test keyring | **PASS**, details below |

What the 6 new unit tests cover:
- the stored object is a `v2:ka:` envelope containing none of the subject, recipient, body, unsubscribe host, tenant id or message id;
- a wrong workspace and a wrong message both give DECRYPT_FAILED, and the failures land in the G5 access-log buffer;
- plaintext and v1-sealed objects are refused;
- idempotency and conflict on the plaintext hash, even though seals are randomised;
- rewrap: dry-run counts per key id and per workspace, an apply in batches of 1, then a clean dry run, then reads with the old key removed;
- rewrap never overwrites an unopenable object, finishes a half-done row, and undoes its write after a retention race;
- registry and delegation.

The forged-plaintext case replaces the earlier hash-mismatch test.

Native run:
- 0185 was applied by the non-superuser owner after hardening; the database stayed HARDENED and a rerun skipped it.
- The schema refuses `contentEncryption='NONE'`, and `contentKeyId` may change.
- In both RLS modes:
  - **the stored object bytes on disk are a `v2:wpka:` envelope and contain no subject, recipient, body text, unsubscribe host, sender name, tenant id, message id, category or JSON;**
  - the row hash differs from the hash of the stored bytes;
  - a flipped ciphertext byte gives DECRYPT_FAILED;
  - a forged validly sealed object gives INTEGRITY_FAILED;
  - workspace A's object at workspace B's key gives DECRYPT_FAILED;
  - the restored original opens again.
- With `ENFORCE_TENANT_RLS=true`, after rotating to `{ current: wpkb, keys: wpka, wpkb }`, the generic `rewrapSecrets({ purposes: ["comm_snapshot.content"] })`:
  - dry run: `{ wpka: 2 }`, would rewrap 2;
  - apply: rewrapped 2, updated 2, raced 0, failed 0, and the file now starts with `v2:wpkb:`;
  - clean dry run: `{ wpkb: 2 }`, 0 to rewrap;
  - reads succeed with only `wpkb` in the keyring.
- After `flushSecretAccess()`, `SecretAccess` has `DECRYPT_USE` and `DECRYPT_FAILED` rows for the purpose, and none contains a ciphertext or content.
- Generated databases and roles 0:0. The cluster was stopped and its directory, password file and scratch files removed.

**Native run scope:** the native run used `WPK_EXCLUDE_FROM=0180`, so other agents' in-progress migrations 0180–0184 were left out. With them included, 0185 applied cleanly on top of them. The post-upgrade HARDENED check then failed for a reason unrelated to WP-K:
- `scripts/db-migrate-local.js` `APPEND_ONLY_TABLES` now lists WP-H's `CommunicationConsentEvent` and `CommunicationPurposeBasisChange`, and the campaign agent's `MarketingCampaignVersion`/`MarketingCampaignVariant`;
- `deploy/vps/sql/check-db-roles.sql` and `harden-db-roles.sql` still list only `PlatformAuditLog`, `SecretAccess` and `CommunicationCreditEntry`;
- so check 14 fails on the WP-H tables.

**For the coordinator:** the role-check and hardening SQL need the same append-only list as the runner.

### Decisions to record
1. The purpose is `comm_snapshot.content`, not `comm.sent_snapshot`. A `comm` prefix would make the registry test flag WP-H's derived-key label `comm.preference_token`. Alternatively, WP-H could register its label.
2. Snapshots are rewrapped by the G5 job through a new `object-store` location shape, not lazily (reason above).
3. Snapshots are always v2 regardless of `SECRET_WRITE_FORMAT`; v1 is refused on read.
4. The master key is the shared G5 KEK. The per-workspace separation is AAD binding plus a per-object data key, not a per-workspace KEK.
5. The viewer copy still neutralises unsubscribe links (§3). Encryption doesn't change §6 item 2, the exact unsubscribe URL kept inside the sealed bytes.
