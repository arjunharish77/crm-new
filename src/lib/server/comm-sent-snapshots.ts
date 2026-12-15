import { randomBytes } from "crypto";
import { executeAsSystem, queryAsSystem, type Queryable } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { canUseModule } from "@/lib/module-access";
import { deletePrivateFile, getFileStorageDriver, readPrivateFile, writePrivateFile, type FileStorageDriver } from "@/lib/storage/file-storage";
import { openSecretV2, sealSecretV2, v2KeyIdOf, type SecretContext } from "@/lib/server/secret-encryption";
import { getSecretKeyring } from "@/lib/server/secret-keyring";
import { credentialRef } from "@/lib/server/secret-locations";
import type { ObjectStoreRewrapOptions, RewrapEntryReport } from "@/lib/server/secret-rewrap";
import {
  SNAPSHOT_CONTENT_TYPE,
  SNAPSHOT_DELETE_RECLAIM_INTERVAL,
  SNAPSHOT_PENDING_ABANDON_INTERVAL,
  SNAPSHOT_RETENTION_INTERVAL,
  SnapshotError,
  buildSnapshotDocument,
  parseSnapshot,
  serializeSnapshot,
  sha256Hex,
  snapshotAadBinding,
  snapshotStorageKey,
  viewerCopy,
  type SentSnapshotDocument,
  type SentSnapshotInput,
} from "@/lib/communication-snapshots/format";

// Communications P2 WP-K (P2_PLAN §7.7; Q13; input I7): the sent-content snapshot service.
//
//   writeSentSnapshot          WP-J calls it once per message at claim, OUTSIDE its claim transaction
//                              (it does storage I/O). Idempotent per (tenant, messageRef).
//   readSentSnapshotForDispatch  WP-J's retry path: the stored bytes, hash-verified, so a retry sends
//                              exactly what was snapshotted instead of re-rendering.
//   readSentSnapshot           the viewer API for the WP-L history modal: tenant-scoped, permission
//                              checked, hash-verified, audited. Returns an explicit "unavailable"
//                              state for expired/missing/corrupt content, never re-rendered content.
//   processSentSnapshotRetention  the retention job body (not registered here; see the WP-K report).
//   expireTenantSentSnapshots  moves a workspace's expiry to now (offboarding/erase), for the job.
//   rewrapSentSnapshots        the G5 rewrap for these objects (secret-rewrap.ts calls it through
//                              its object-store location; scripts/secrets-rewrap.ts runs it).
//
// Encryption (owner decision 13 Dec): the canonical document is sealed in the CRM before upload with
// the G5 keyring, always format v2 (fresh data key per object, wrapped by the current master key),
// purpose comm_snapshot.content, AAD = workspace (G5 scope) + message id (binding). Only the sealed
// text is ever handed to storage; SSE-S3 stays underneath. The row's SHA-256 and size are over the
// PLAINTEXT, checked again after every decrypt. A wrong workspace, message or key, a retired key or a
// tampered object fails closed ("unavailable" for viewers, an error for dispatch) and is recorded by
// the G5 access log (DECRYPT_FAILED row + platform alert).
//
// Storage: the CRM storage abstraction (src/lib/storage/file-storage.ts): S3 app-files bucket in
// production (private, SSE-S3, no presigned links), the local private folder elsewhere. Pools:
// tenant work runs in withTransaction with app.tenant_id set, which is the restricted runtime login
// when ENFORCE_TENANT_RLS=true (forced RLS on the table). The retention scan is cross-tenant and runs
// on the owner pool (queryAsSystem), as the other expiry jobs do.

export type SnapshotStorage = {
  driver(): FileStorageDriver;
  put(key: string, bytes: Buffer): Promise<{ checksum: string }>;
  get(key: string): Promise<Buffer>;
  remove(key: string): Promise<void>;
};

export const fileSnapshotStorage: SnapshotStorage = {
  driver: () => getFileStorageDriver(),
  put: async (key, bytes) => {
    const written = await writePrivateFile(key, bytes, { contentType: SNAPSHOT_CONTENT_TYPE });
    return { checksum: written.checksum };
  },
  get: (key) => readPrivateFile(key),
  remove: (key) => deletePrivateFile(key),
};

export type SnapshotRow = {
  id: string;
  tenantId: string;
  messageRef: string;
  category: string;
  entityType: string | null;
  entityId: string | null;
  storageKey: string;
  storageDriver: FileStorageDriver;
  sha256: string;
  byteSize: number;
  state: "PENDING" | "STORED" | "DELETING" | "DELETED";
  contentKeyId: string;
  createdAt: Date | string;
  storedAt: Date | string | null;
  expiresAt: Date | string;
  expired: boolean;
};

export type NewSnapshotRow = Omit<SnapshotRow, "state" | "createdAt" | "storedAt" | "expiresAt" | "expired" | "contentKeyId"> & { createdBy: string | null; contentKeyId: string };

export type RewrapCandidate = { id: string; tenantId: string; messageRef: string; storageKey: string; sha256: string; byteSize: number; contentKeyId: string };

/** Database seam: the PostgreSQL implementation below; unit tests pass an in-memory one. */
export type SnapshotRepository = {
  insertOrGet(row: NewSnapshotRow): Promise<{ row: SnapshotRow; inserted: boolean }>;
  markStored(tenantId: string, id: string, contentKeyId: string): Promise<SnapshotRow | null>;
  find(tenantId: string, by: { id?: string; messageRef?: string }): Promise<SnapshotRow | null>;
  claimDue(limit: number): Promise<Array<{ id: string; tenantId: string; storageKey: string }>>;
  markDeleted(id: string): Promise<boolean>;
  markDeleteFailed(id: string, code: string): Promise<void>;
  expireTenant(tenantId: string): Promise<number>;
  /** Rewrap (system, cross-tenant): live rows per key id, rows still under another key, CAS of the key id. */
  keyIdCounts(tenantId?: string): Promise<Array<{ keyId: string; state: string; n: number }>>;
  listForRewrap(currentKeyId: string, afterId: string, limit: number, tenantId?: string): Promise<RewrapCandidate[]>;
  swapKeyId(id: string, fromKeyId: string, toKeyId: string): Promise<boolean>;
  stateOf(id: string): Promise<string | null>;
};

/** Crypto seam: the G5 module by default; tests may pass a keyring through setSecretKeyringForProcess. */
export type SnapshotCrypto = {
  currentKeyId(): string;
  seal(plaintext: string, ctx: SecretContext): string;
  open(sealed: string, ctx: SecretContext, options?: { record?: boolean }): string;
  keyIdOf(sealed: string): string | null;
};

export const SNAPSHOT_SECRET_PURPOSE = "comm_snapshot.content" as const;

export const g5SnapshotCrypto: SnapshotCrypto = {
  currentKeyId: () => getSecretKeyring().current,
  seal: (plaintext, ctx) => sealSecretV2(plaintext, ctx),
  open: (sealed, ctx, options) => openSecretV2(sealed, ctx, options),
  keyIdOf: (sealed) => v2KeyIdOf(sealed),
};

/** The G5 context of one snapshot: workspace scope + message binding; the row id only names it in the access log. */
export function snapshotSecretContext(row: { id: string; tenantId: string; messageRef: string }): SecretContext {
  return { purpose: SNAPSHOT_SECRET_PURPOSE, tenantId: row.tenantId, ref: credentialRef(SNAPSHOT_SECRET_PURPOSE, row.id), binding: snapshotAadBinding(row.messageRef) };
}

export type SnapshotViewer = {
  id: string;
  tenantId: string | null;
  isTenantAdmin?: boolean | null;
  isPlatformAdmin?: boolean | null;
  isImpersonating?: boolean | null;
  impersonatedBy?: string | null;
  [key: string]: unknown;
};

export type SnapshotAuditEntry = { action: typeof SNAPSHOT_AUDIT.VIEWED; snapshotId: string; messageRef: string; outcome: string };

export type SnapshotDeps = {
  repo: SnapshotRepository;
  storage: SnapshotStorage;
  crypto: SnapshotCrypto;
  /** Throws (any error) when the viewer may not open the record. */
  assertRecordVisible: (viewer: SnapshotViewer, entityType: string, entityId: string) => Promise<void>;
  audit: (viewer: SnapshotViewer, entry: SnapshotAuditEntry) => Promise<void>;
  warn: (msg: string, fields: Record<string, unknown>) => void;
};

export const SNAPSHOT_AUDIT = { VIEWED: "COMMUNICATION_SNAPSHOT_VIEWED" } as const;

const COLUMNS = `id, "tenantId", "messageRef", category, "entityType", "entityId", "storageKey", "storageDriver", sha256, "byteSize", state, "contentKeyId",
  "createdAt", "storedAt", "expiresAt", ("expiresAt" <= now()) as expired`;

function tenantTx<T>(tenantId: string, actorId: string | null, fn: (tx: Queryable) => Promise<T>) {
  // Restricted runtime login when ENFORCE_TENANT_RLS=true; owner pool with app.tenant_id otherwise.
  return withTransaction({ id: actorId ?? "", tenantId }, fn);
}

export const postgresSnapshotRepository: SnapshotRepository = {
  async insertOrGet(row) {
    return tenantTx(row.tenantId, row.createdBy, async (tx) => {
      const inserted = await tx.query<SnapshotRow>(
        `insert into "CommunicationSentSnapshot"
           (id, "tenantId", "messageRef", category, "entityType", "entityId", "storageKey", "storageDriver", sha256, "byteSize", "createdBy", "expiresAt", "contentEncryption", "contentKeyId")
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, now() + $12::interval, 'G5_V2', $13)
         on conflict ("tenantId", "messageRef") do nothing
         returning ${COLUMNS}`,
        [row.id, row.tenantId, row.messageRef, row.category, row.entityType, row.entityId, row.storageKey, row.storageDriver, row.sha256, row.byteSize, row.createdBy, SNAPSHOT_RETENTION_INTERVAL, row.contentKeyId],
      );
      if (inserted.rows[0]) return { row: inserted.rows[0], inserted: true };
      const existing = await tx.query<SnapshotRow>(`select ${COLUMNS} from "CommunicationSentSnapshot" where "tenantId" = $1 and "messageRef" = $2`, [row.tenantId, row.messageRef]);
      if (!existing.rows[0]) throw new SnapshotError("SNAPSHOT_STORAGE_FAILED", "insert-race");
      return { row: existing.rows[0], inserted: false };
    });
  },
  async markStored(tenantId, id, contentKeyId) {
    return tenantTx(tenantId, null, async (tx) => {
      await tx.query(`update "CommunicationSentSnapshot" set state = 'STORED', "storedAt" = now(), "contentKeyId" = $3 where "tenantId" = $1 and id = $2 and state = 'PENDING'`, [tenantId, id, contentKeyId]);
      const found = await tx.query<SnapshotRow>(`select ${COLUMNS} from "CommunicationSentSnapshot" where "tenantId" = $1 and id = $2`, [tenantId, id]);
      return found.rows[0] ?? null;
    });
  },
  async find(tenantId, by) {
    return tenantTx(tenantId, null, async (tx) => {
      const found = by.id
        ? await tx.query<SnapshotRow>(`select ${COLUMNS} from "CommunicationSentSnapshot" where "tenantId" = $1 and id = $2`, [tenantId, by.id])
        : await tx.query<SnapshotRow>(`select ${COLUMNS} from "CommunicationSentSnapshot" where "tenantId" = $1 and "messageRef" = $2`, [tenantId, by.messageRef]);
      return found.rows[0] ?? null;
    });
  },
  // BACKGROUND_JOB (cross-tenant scan, owner pool like exports.processExpiry). One statement claims a
  // batch with SKIP LOCKED, so two workers never take the same row; the storage delete happens after
  // the claim commits, never inside a transaction.
  async claimDue(limit) {
    return queryAsSystem<{ id: string; tenantId: string; storageKey: string }>(
      `with due as (
         select id from "CommunicationSentSnapshot"
          where (state = 'STORED' and "expiresAt" <= now())
             or (state = 'PENDING' and ("expiresAt" <= now() or "createdAt" <= now() - $2::interval))
             or (state = 'DELETING' and "deleteClaimedAt" <= now() - $3::interval)
          order by "expiresAt", id
          limit $1
          for update skip locked)
       update "CommunicationSentSnapshot" s
          set state = 'DELETING', "deleteClaimedAt" = now(), "deleteAttempts" = s."deleteAttempts" + 1
         from due where s.id = due.id
       returning s.id, s."tenantId", s."storageKey"`,
      [limit, SNAPSHOT_PENDING_ABANDON_INTERVAL, SNAPSHOT_DELETE_RECLAIM_INTERVAL],
    );
  },
  async markDeleted(id) {
    const count = await executeAsSystem(
      `update "CommunicationSentSnapshot" set state = 'DELETED', "deletedAt" = now(), "lastErrorCode" = null where id = $1 and state = 'DELETING'`,
      [id],
    );
    return count === 1;
  },
  async markDeleteFailed(id, code) {
    await executeAsSystem(`update "CommunicationSentSnapshot" set "lastErrorCode" = $2 where id = $1 and state = 'DELETING'`, [id, code]);
  },
  async expireTenant(tenantId) {
    return tenantTx(tenantId, null, async (tx) => {
      const result = await tx.query(
        `update "CommunicationSentSnapshot" set "expiresAt" = greatest(now(), "createdAt") where "tenantId" = $1 and state in ('PENDING', 'STORED') and "expiresAt" > now()`,
        [tenantId],
      );
      return result.rowCount ?? 0;
    });
  },
  // The rewrap runs as a platform CLI job (owner pool, cross-tenant), like secret-rewrap.ts.
  async keyIdCounts(tenantId) {
    const rows = await queryAsSystem<{ keyId: string; state: string; n: number }>(
      `select "contentKeyId" as "keyId", state, count(*)::int as n from "CommunicationSentSnapshot"
        where state in ('PENDING', 'STORED') and ($1::text is null or "tenantId" = $1) group by 1, 2 order by 1, 2`,
      [tenantId ?? null],
    );
    return rows.map((row) => ({ ...row, n: Number(row.n) }));
  },
  async listForRewrap(currentKeyId, afterId, limit, tenantId) {
    return queryAsSystem<RewrapCandidate>(
      `select id, "tenantId", "messageRef", "storageKey", sha256, "byteSize", "contentKeyId" from "CommunicationSentSnapshot"
        where state = 'STORED' and "contentKeyId" <> $1 and id > $2 and ($4::text is null or "tenantId" = $4)
        order by id limit $3`,
      [currentKeyId, afterId, limit, tenantId ?? null],
    );
  },
  async swapKeyId(id, fromKeyId, toKeyId) {
    const count = await executeAsSystem(
      `update "CommunicationSentSnapshot" set "contentKeyId" = $3 where id = $1 and "contentKeyId" = $2 and state = 'STORED'`,
      [id, fromKeyId, toKeyId],
    );
    return count === 1;
  },
  async stateOf(id) {
    const rows = await queryAsSystem<{ state: string }>(`select state from "CommunicationSentSnapshot" where id = $1`, [id]);
    return rows[0]?.state ?? null;
  },
};

async function defaultAssertRecordVisible(viewer: SnapshotViewer, entityType: string, entityId: string) {
  const { assertRecordVisibleForUser } = await import("@/lib/server/crm");
  await assertRecordVisibleForUser(viewer as never, entityType, entityId);
}

async function defaultAudit(viewer: SnapshotViewer, entry: SnapshotAuditEntry) {
  const { writeAuditRow } = await import("@/lib/server/audit-write");
  await writeAuditRow(
    { id: viewer.id, tenantId: viewer.tenantId, isPlatformAdmin: !!viewer.isPlatformAdmin, isImpersonating: viewer.isImpersonating ?? null, impersonatedBy: viewer.impersonatedBy ?? null },
    { action: entry.action, entityType: "COMMUNICATION_SENT_SNAPSHOT", entityId: entry.snapshotId, after: { messageRef: entry.messageRef, outcome: entry.outcome } },
  );
}

function defaultWarn(msg: string, fields: Record<string, unknown>) {
  void import("@/lib/server/logger").then(({ logEvent }) => logEvent("warn", msg, fields)).catch(() => undefined);
}

const defaultDeps: SnapshotDeps = {
  repo: postgresSnapshotRepository,
  storage: fileSnapshotStorage,
  crypto: g5SnapshotCrypto,
  assertRecordVisible: defaultAssertRecordVisible,
  audit: defaultAudit,
  warn: defaultWarn,
};

function deps(overrides?: Partial<SnapshotDeps>): SnapshotDeps {
  return { ...defaultDeps, ...overrides };
}

function newSnapshotId() {
  return randomBytes(18).toString("base64url"); // 24 chars, [A-Za-z0-9_-]
}

function iso(value: Date | string | null) {
  return value === null ? null : new Date(value).toISOString();
}

export type WriteSnapshotResult = {
  snapshotId: string;
  messageRef: string;
  storageKey: string;
  sha256: string;
  byteSize: number;
  createdAt: string;
  expiresAt: string;
  /** false when this message already had a stored snapshot with the same bytes. */
  created: boolean;
};

function resultOf(row: SnapshotRow, created: boolean): WriteSnapshotResult {
  return { snapshotId: row.id, messageRef: row.messageRef, storageKey: row.storageKey, sha256: row.sha256, byteSize: Number(row.byteSize), createdAt: iso(row.createdAt)!, expiresAt: iso(row.expiresAt)!, created };
}

/**
 * Store the exact rendered message once per (tenant, messageRef).
 *
 * - Same message, same bytes again: returns the existing snapshot (`created: false`); an unfinished
 *   earlier attempt (PENDING) is completed with the same key.
 * - Same message, different bytes: `SNAPSHOT_CONFLICT`. The first snapshot is the record of what was
 *   sent; WP-J must send it (readSentSnapshotForDispatch), never a re-render.
 * - Attachments: `ATTACHMENTS_DISABLED`. AUTHENTICATION category: `SNAPSHOT_CATEGORY_NOT_ALLOWED`.
 * - Already purged by retention: `SNAPSHOT_EXPIRED`.
 */
export async function writeSentSnapshot(input: SentSnapshotInput, overrides?: Partial<SnapshotDeps>): Promise<WriteSnapshotResult> {
  const d = deps(overrides);
  const document = buildSnapshotDocument(input);
  const { bytes, sha256, byteSize } = serializeSnapshot(document);
  const id = newSnapshotId();
  const candidate: NewSnapshotRow = {
    id,
    tenantId: input.tenantId,
    messageRef: input.messageRef,
    category: document.category,
    entityType: input.record?.entityType ?? null,
    entityId: input.record?.entityId ?? null,
    storageKey: snapshotStorageKey(input.tenantId, id, new Date()),
    storageDriver: d.storage.driver(),
    sha256,
    byteSize,
    createdBy: input.createdBy ?? null,
    contentKeyId: d.crypto.currentKeyId(),
  };

  const { row, inserted } = await d.repo.insertOrGet(candidate);
  if (row.sha256 !== sha256) throw new SnapshotError("SNAPSHOT_CONFLICT");
  if (row.state === "STORED") return resultOf(row, false);
  if (row.state !== "PENDING") throw new SnapshotError("SNAPSHOT_EXPIRED");

  // Seal before anything leaves the process: only the v2 text is handed to storage.
  const sealed = d.crypto.seal(bytes.toString("utf8"), snapshotSecretContext(row));
  const keyId = d.crypto.keyIdOf(sealed);
  if (!keyId) throw new SnapshotError("SNAPSHOT_STORAGE_FAILED", "seal");
  const object = Buffer.from(sealed, "utf8");
  try {
    const written = await d.storage.put(row.storageKey, object);
    if (written.checksum !== sha256Hex(object)) throw new SnapshotError("SNAPSHOT_STORAGE_FAILED", "checksum");
  } catch (error) {
    if (error instanceof SnapshotError) throw error;
    d.warn("COMM_SNAPSHOT_STORE_FAILED", { snapshotId: row.id, code: (error as { code?: string })?.code ?? null });
    throw new SnapshotError("SNAPSHOT_STORAGE_FAILED");
  }

  const stored = await d.repo.markStored(row.tenantId, row.id, keyId);
  if (stored?.state === "STORED") return resultOf(stored, inserted);
  // Retention took the row while we were uploading (abandoned PENDING): remove what we just wrote.
  await d.storage.remove(row.storageKey).catch(() => undefined);
  throw new SnapshotError("SNAPSHOT_EXPIRED");
}

type LoadFailure = "MISSING" | "INTEGRITY_FAILED" | "DECRYPT_FAILED";

/** Object -> G5 open (workspace + message AAD) -> plaintext size and SHA-256 -> owner check. */
async function loadVerified(d: SnapshotDeps, row: Pick<SnapshotRow, "id" | "tenantId" | "messageRef" | "storageKey" | "sha256" | "byteSize">, options: { record?: boolean } = {}): Promise<{ ok: true; document: SentSnapshotDocument; plaintext: Buffer; sealed: string } | { ok: false; reason: LoadFailure }> {
  let object: Buffer;
  try {
    object = await d.storage.get(row.storageKey);
  } catch (error) {
    if ((error as { code?: string })?.code === "ENOENT") return { ok: false, reason: "MISSING" };
    throw new SnapshotError("SNAPSHOT_STORAGE_FAILED");
  }
  const sealed = object.toString("utf8");
  let bytes: Buffer;
  try {
    bytes = Buffer.from(d.crypto.open(sealed, snapshotSecretContext(row), options), "utf8");
  } catch {
    // Wrong workspace or message (AAD), retired or wrong key, tampered or plaintext object.
    return { ok: false, reason: "DECRYPT_FAILED" };
  }
  if (bytes.length !== Number(row.byteSize) || sha256Hex(bytes) !== row.sha256) return { ok: false, reason: "INTEGRITY_FAILED" };
  try {
    return { ok: true, document: parseSnapshot(bytes, { tenantId: row.tenantId, messageRef: row.messageRef }), plaintext: bytes, sealed };
  } catch {
    return { ok: false, reason: "INTEGRITY_FAILED" };
  }
}

/**
 * WP-J only (system path, no viewer): the stored document for a message, hash-verified, so a retry
 * sends exactly the snapshotted content. Throws SNAPSHOT_NOT_FOUND / SNAPSHOT_EXPIRED /
 * SNAPSHOT_INTEGRITY_FAILED; never returns content that fails the hash.
 */
export async function readSentSnapshotForDispatch(args: { tenantId: string; messageRef: string }, overrides?: Partial<SnapshotDeps>) {
  if (!args.tenantId) throw new SnapshotError("TENANT_CONTEXT_REQUIRED");
  const d = deps(overrides);
  const row = await d.repo.find(args.tenantId, { messageRef: args.messageRef });
  if (!row || row.state === "PENDING") throw new SnapshotError("SNAPSHOT_NOT_FOUND");
  if (row.state !== "STORED" || row.expired) throw new SnapshotError("SNAPSHOT_EXPIRED");
  const loaded = await loadVerified(d, row);
  if (!loaded.ok) {
    d.warn("COMM_SNAPSHOT_INTEGRITY_FAILED", { snapshotId: row.id, reason: loaded.reason });
    throw new SnapshotError("SNAPSHOT_INTEGRITY_FAILED", loaded.reason);
  }
  return { snapshotId: row.id, sha256: row.sha256, document: loaded.document };
}

export type SnapshotUnavailableReason = "EXPIRED" | "PENDING" | "MISSING" | "INTEGRITY_FAILED" | "DECRYPT_FAILED";

export type ReadSnapshotResult =
  | {
      available: true;
      snapshotId: string;
      messageRef: string;
      category: string;
      createdAt: string;
      expiresAt: string;
      sha256: string;
      content: SentSnapshotDocument;
    }
  | { available: false; snapshotId: string; messageRef: string; reason: SnapshotUnavailableReason; createdAt: string; expiresAt: string };

function isAdmin(viewer: SnapshotViewer) {
  return !!(viewer.isTenantAdmin || viewer.isPlatformAdmin);
}

/**
 * The viewer API (WP-L history modal). Tenant-scoped: the lookup uses the viewer's own workspace,
 * so another workspace's snapshot is SNAPSHOT_NOT_FOUND, exactly like a missing one. Permission:
 * Tenant Admins (and an impersonating Super Admin inside the workspace) may open any snapshot of the
 * workspace; anyone else needs the Activities module and must be able to open the linked lead or
 * opportunity, and a snapshot without a linked record is admin-only. Every opened snapshot (and every
 * unavailable outcome) is written to "AuditLog". Content is the viewer copy: unsubscribe links
 * neutralised, BCC only for admins. WP-L must still render the HTML in a sandboxed frame (E14).
 */
export async function readSentSnapshot(
  viewer: SnapshotViewer,
  by: { snapshotId?: string; messageRef?: string },
  overrides?: Partial<SnapshotDeps>,
): Promise<ReadSnapshotResult> {
  if (!viewer?.tenantId || !viewer.id) throw new SnapshotError("TENANT_CONTEXT_REQUIRED");
  if (!by.snapshotId === !by.messageRef) throw new SnapshotError("SNAPSHOT_INVALID", "snapshotId or messageRef");
  const d = deps(overrides);
  const row = await d.repo.find(viewer.tenantId, by.snapshotId ? { id: by.snapshotId } : { messageRef: by.messageRef });
  if (!row || row.tenantId !== viewer.tenantId) throw new SnapshotError("SNAPSHOT_NOT_FOUND");

  if (!isAdmin(viewer)) {
    if (!row.entityType || !row.entityId) throw new SnapshotError("SNAPSHOT_NOT_FOUND");
    if (!canUseModule(viewer as never, "activities", "read")) throw new SnapshotError("SNAPSHOT_NOT_FOUND");
    try {
      await d.assertRecordVisible(viewer, row.entityType, row.entityId);
    } catch {
      throw new SnapshotError("SNAPSHOT_NOT_FOUND");
    }
  }

  const base = { snapshotId: row.id, messageRef: row.messageRef, createdAt: iso(row.createdAt)!, expiresAt: iso(row.expiresAt)! };
  const unavailable = async (reason: SnapshotUnavailableReason): Promise<ReadSnapshotResult> => {
    await d.audit(viewer, { action: SNAPSHOT_AUDIT.VIEWED, snapshotId: row.id, messageRef: row.messageRef, outcome: `UNAVAILABLE_${reason}` });
    return { available: false, reason, ...base };
  };

  if (row.state === "DELETING" || row.state === "DELETED" || row.expired) return unavailable("EXPIRED");
  if (row.state === "PENDING") return unavailable("PENDING");
  const loaded = await loadVerified(d, row);
  if (!loaded.ok) {
    d.warn("COMM_SNAPSHOT_INTEGRITY_FAILED", { snapshotId: row.id, reason: loaded.reason });
    return unavailable(loaded.reason);
  }
  await d.audit(viewer, { action: SNAPSHOT_AUDIT.VIEWED, snapshotId: row.id, messageRef: row.messageRef, outcome: "VIEWED" });
  return { available: true, ...base, category: row.category, sha256: row.sha256, content: viewerCopy(loaded.document, { showBcc: isAdmin(viewer) }) };
}

export type RetentionRunResult = { claimed: number; deleted: number; failed: number; batches: number };

/**
 * The retention job body: delete expired (and abandoned) snapshot objects and mark their rows
 * DELETED, in batches. Idempotent and safe to run concurrently: rows are claimed with SKIP LOCKED;
 * deleting a missing object succeeds; a failed delete stays DELETING with lastErrorCode and is
 * retried after the reclaim interval. With S3 versioning (app-files bucket), the delete leaves a
 * delete marker; the bucket's 30-day noncurrent-version rule removes the bytes.
 */
export async function processSentSnapshotRetention(
  options: { batchSize?: number; maxBatches?: number } = {},
  overrides?: Partial<SnapshotDeps>,
): Promise<RetentionRunResult> {
  const d = deps(overrides);
  const batchSize = Math.min(500, Math.max(1, Math.floor(options.batchSize ?? 200)));
  const maxBatches = Math.min(50, Math.max(1, Math.floor(options.maxBatches ?? 5)));
  const result: RetentionRunResult = { claimed: 0, deleted: 0, failed: 0, batches: 0 };
  for (let batch = 0; batch < maxBatches; batch += 1) {
    const claimed = await d.repo.claimDue(batchSize);
    if (!claimed.length) break;
    result.batches += 1;
    result.claimed += claimed.length;
    for (const row of claimed) {
      try {
        await d.storage.remove(row.storageKey);
      } catch (error) {
        result.failed += 1;
        await d.repo.markDeleteFailed(row.id, "STORAGE_DELETE_FAILED");
        d.warn("COMM_SNAPSHOT_DELETE_FAILED", { snapshotId: row.id, errorName: (error as { name?: string })?.name ?? null });
        continue;
      }
      if (await d.repo.markDeleted(row.id)) result.deleted += 1;
    }
    if (claimed.length < batchSize) break;
  }
  return result;
}

/**
 * Workspace offboarding / erase: bring every live snapshot's expiry forward to now so the next
 * retention run deletes the objects. Tenant-scoped (restricted login under ENFORCE_TENANT_RLS).
 */
export async function expireTenantSentSnapshots(tenantId: string, overrides?: Partial<SnapshotDeps>) {
  if (!tenantId) throw new SnapshotError("TENANT_CONTEXT_REQUIRED");
  return deps(overrides).repo.expireTenant(tenantId);
}

/**
 * G5 rewrap for sent snapshots (G5_CREDENTIAL_CONTRACT.md §3.2 "rewrap job", §3.4 master-key
 * rotation step 3). Snapshots are immutable and never rewritten by the app, so lazy re-encryption on
 * write would leave them under an old key for up to 2 years and block retiring it; they are moved by
 * this job instead, called by secret-rewrap.ts for the object-store location (so
 * scripts/secrets-rewrap.ts --dry-run / --apply and secrets-keycheck.ts retire include them).
 *
 * - Dry run: counts live rows (STORED, PENDING) per "contentKeyId"; "rewrapped" = STORED rows that
 *   would move. No object is read.
 * - Apply: STORED rows whose key id is not current, in keyset batches on the owner pool. Each object
 *   is opened with the same context (workspace + message AAD; no access-log row, the job reports
 *   counts), its plaintext SHA-256 checked against the row, re-sealed under the current key and
 *   written over the same key; then the row's key id is compare-and-swapped. An object already under
 *   the current key (a run stopped after the upload) only gets the swap.
 * - Never overwrites what it can't open or verify: reported in `failed` (the content stays readable
 *   only with the old key; keep that key until the snapshot expires or is resolved).
 * - Lost race with retention (row no longer STORED): the freshly written object is removed again.
 * - With S3 versioning, the replaced object version (old key) stays 30 days; retire the old key
 *   31 days after the clean dry run, exactly as the contract's rotation step 5 says.
 * PENDING rows under an old key are not moved: retention removes them within an hour.
 */
export async function rewrapSentSnapshots(options: ObjectStoreRewrapOptions, report: RewrapEntryReport, overrides?: Partial<SnapshotDeps>): Promise<void> {
  const d = deps(overrides);
  const current = d.crypto.currentKeyId();
  for (const count of await d.repo.keyIdCounts(options.tenantId)) {
    report.rows += count.n;
    report.values[count.keyId] = (report.values[count.keyId] ?? 0) + count.n;
    if (options.dryRun && count.state === "STORED" && count.keyId !== current) report.rewrapped += count.n;
  }
  if (options.dryRun) return;
  const batchSize = Math.min(Math.max(options.batchSize ?? 100, 1), 1000);
  let after = "";
  for (;;) {
    const rows = await d.repo.listForRewrap(current, after, batchSize, options.tenantId);
    if (!rows.length) break;
    after = rows[rows.length - 1].id;
    for (const row of rows) {
      const fail = (code: string) => report.failed.push({ id: row.id, tenantId: row.tenantId, column: "storageKey", field: null, code });
      let loaded: Awaited<ReturnType<typeof loadVerified>>;
      try {
        loaded = await loadVerified(d, row, { record: false });
      } catch {
        fail("SNAPSHOT_STORAGE_FAILED");
        continue;
      }
      if (!loaded.ok) {
        fail(loaded.reason === "DECRYPT_FAILED" ? "SECRET_DECRYPT_FAILED" : loaded.reason === "MISSING" ? "SNAPSHOT_MISSING" : "SNAPSHOT_INTEGRITY_FAILED");
        continue;
      }
      let wrote = false;
      if (d.crypto.keyIdOf(loaded.sealed) !== current) {
        const resealed = d.crypto.seal(loaded.plaintext.toString("utf8"), snapshotSecretContext(row));
        const object = Buffer.from(resealed, "utf8");
        try {
          const written = await d.storage.put(row.storageKey, object);
          if (written.checksum !== sha256Hex(object)) throw new Error("checksum");
        } catch {
          fail("SNAPSHOT_STORAGE_FAILED");
          continue;
        }
        wrote = true;
        report.rewrapped += 1;
      }
      await options.beforeUpdate?.(SNAPSHOT_SECRET_PURPOSE, row.id);
      if (await d.repo.swapKeyId(row.id, row.contentKeyId, current)) {
        report.rowsUpdated += 1;
        continue;
      }
      report.raced += 1;
      const state = await d.repo.stateOf(row.id);
      if (wrote && state !== "STORED") await d.storage.remove(row.storageKey).catch(() => undefined);
    }
    if (rows.length < batchSize) break;
  }
}
