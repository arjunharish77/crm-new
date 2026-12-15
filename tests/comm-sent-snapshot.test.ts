import { readFileSync } from "fs";
import { randomBytes } from "crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { explicitSecretKeyring, setSecretKeyringForProcess } from "@/lib/server/secret-keyring";
import { sealSecretV2, encryptSecretWith } from "@/lib/server/secret-encryption";
import { pendingSecretAccess, resetSecretAccessBuffer } from "@/lib/server/secret-access";
import { SECRET_LOCATIONS } from "@/lib/server/secret-locations";
import type { RewrapEntryReport } from "@/lib/server/secret-rewrap";
import {
  MAX_SNAPSHOT_BYTES,
  REDACTED_UNSUBSCRIBE_LINK,
  SnapshotError,
  assertNoAttachments,
  buildSnapshotDocument,
  serializeSnapshot,
  snapshotStorageKey,
  type SentSnapshotInput,
} from "@/lib/communication-snapshots/format";
import {
  expireTenantSentSnapshots,
  processSentSnapshotRetention,
  readSentSnapshot,
  rewrapSentSnapshots,
  snapshotSecretContext,
  readSentSnapshotForDispatch,
  writeSentSnapshot,
  type NewSnapshotRow,
  type SnapshotAuditEntry,
  type SnapshotDeps,
  type SnapshotRepository,
  type SnapshotRow,
  type SnapshotStorage,
} from "@/lib/server/comm-sent-snapshots";

// P2 WP-K: sent-content snapshot. In-memory repository (same rules as migration 0185: unique per
// tenant + message, tenant-scoped lookups, forward-only states), a fake storage driver and the real
// G5 crypto under an explicit test keyring (owner decision 13 Dec: sealed before upload).

const KEY_A = randomBytes(32);
const KEY_B = randomBytes(32);
const keyringA = explicitSecretKeyring({ current: "ka", keys: { ka: KEY_A } });
const keyringAB = explicitSecretKeyring({ current: "kb", keys: { ka: KEY_A, kb: KEY_B } });
const keyringBOnly = explicitSecretKeyring({ current: "kb", keys: { kb: KEY_B } });
beforeEach(() => { setSecretKeyringForProcess(keyringA); resetSecretAccessBuffer(); });
afterEach(() => { setSecretKeyringForProcess(null); resetSecretAccessBuffer(); });

const DAY = 86_400_000;

class MemoryRepo implements SnapshotRepository {
  rows = new Map<string, SnapshotRow & { deleteClaimedAt: number | null; lastErrorCode: string | null }>();
  now = Date.now();
  private view(row: SnapshotRow): SnapshotRow {
    return { ...row, expired: new Date(row.expiresAt).getTime() <= this.now };
  }
  async insertOrGet(row: NewSnapshotRow) {
    const existing = [...this.rows.values()].find(r => r.tenantId === row.tenantId && r.messageRef === row.messageRef);
    if (existing) return { row: this.view(existing), inserted: false };
    const created = new Date(this.now);
    const stored = { ...row, state: "PENDING" as const, createdAt: created, storedAt: null, expiresAt: new Date(this.now + 730 * DAY), expired: false, deleteClaimedAt: null, lastErrorCode: null };
    this.rows.set(row.id, stored);
    return { row: this.view(stored), inserted: true };
  }
  async markStored(tenantId: string, id: string, contentKeyId: string) {
    const row = this.rows.get(id);
    if (!row || row.tenantId !== tenantId) return null;
    if (row.state === "PENDING") Object.assign(row, { state: "STORED", storedAt: new Date(this.now), contentKeyId });
    return this.view(row);
  }
  async keyIdCounts(tenantId?: string) {
    const counts = new Map<string, { keyId: string; state: string; n: number }>();
    for (const r of this.rows.values()) {
      if ((r.state !== "STORED" && r.state !== "PENDING") || (tenantId && r.tenantId !== tenantId)) continue;
      const k = `${r.contentKeyId}|${r.state}`;
      counts.set(k, { keyId: r.contentKeyId, state: r.state, n: (counts.get(k)?.n ?? 0) + 1 });
    }
    return [...counts.values()];
  }
  async listForRewrap(current: string, after: string, limit: number, tenantId?: string) {
    return [...this.rows.values()]
      .filter(r => r.state === "STORED" && r.contentKeyId !== current && r.id > after && (!tenantId || r.tenantId === tenantId))
      .sort((a, b) => (a.id < b.id ? -1 : 1)).slice(0, limit)
      .map(r => ({ id: r.id, tenantId: r.tenantId, messageRef: r.messageRef, storageKey: r.storageKey, sha256: r.sha256, byteSize: r.byteSize, contentKeyId: r.contentKeyId }));
  }
  async swapKeyId(id: string, from: string, to: string) {
    const row = this.rows.get(id);
    if (!row || row.state !== "STORED" || row.contentKeyId !== from) return false;
    row.contentKeyId = to;
    return true;
  }
  async stateOf(id: string) {
    return this.rows.get(id)?.state ?? null;
  }
  async find(tenantId: string, by: { id?: string; messageRef?: string }) {
    const row = [...this.rows.values()].find(r => r.tenantId === tenantId && (by.id ? r.id === by.id : r.messageRef === by.messageRef));
    return row ? this.view(row) : null;
  }
  async claimDue(limit: number) {
    const due = [...this.rows.values()].filter(r =>
      (r.state === "STORED" && new Date(r.expiresAt).getTime() <= this.now)
      || (r.state === "PENDING" && (new Date(r.expiresAt).getTime() <= this.now || new Date(r.createdAt).getTime() <= this.now - 3_600_000))
      || (r.state === "DELETING" && (r.deleteClaimedAt ?? 0) <= this.now - 900_000)).slice(0, limit);
    for (const r of due) Object.assign(r, { state: "DELETING", deleteClaimedAt: this.now });
    return due.map(r => ({ id: r.id, tenantId: r.tenantId, storageKey: r.storageKey }));
  }
  async markDeleted(id: string) {
    const row = this.rows.get(id);
    if (!row || row.state !== "DELETING") return false;
    Object.assign(row, { state: "DELETED", lastErrorCode: null });
    return true;
  }
  async markDeleteFailed(id: string, code: string) {
    const row = this.rows.get(id);
    if (row?.state === "DELETING") row.lastErrorCode = code;
  }
  async expireTenant(tenantId: string) {
    let n = 0;
    for (const row of this.rows.values()) {
      if (row.tenantId === tenantId && (row.state === "PENDING" || row.state === "STORED") && new Date(row.expiresAt).getTime() > this.now) {
        row.expiresAt = new Date(this.now);
        n += 1;
      }
    }
    return n;
  }
}

class FakeStorage implements SnapshotStorage {
  objects = new Map<string, Buffer>();
  puts = 0;
  failDeletes = new Set<string>();
  driver() { return "local" as const; }
  async put(key: string, bytes: Buffer) {
    this.puts += 1;
    this.objects.set(key, Buffer.from(bytes));
    return { checksum: (await import("crypto")).createHash("sha256").update(bytes).digest("hex") };
  }
  async get(key: string) {
    const found = this.objects.get(key);
    if (!found) throw Object.assign(new Error("PRIVATE_FILE_NOT_FOUND"), { code: "ENOENT" });
    return Buffer.from(found);
  }
  async remove(key: string) {
    if (this.failDeletes.has(key)) throw Object.assign(new Error("boom"), { name: "AccessDenied" });
    this.objects.delete(key);
  }
}

function setup(extra: Partial<SnapshotDeps> = {}) {
  const repo = new MemoryRepo();
  const storage = new FakeStorage();
  const audits: Array<SnapshotAuditEntry & { viewer: string }> = [];
  const visible = new Set<string>(["LEAD:lead_1"]);
  const deps: Partial<SnapshotDeps> = {
    repo,
    storage,
    audit: async (viewer, entry) => { audits.push({ ...entry, viewer: viewer.id }); },
    assertRecordVisible: async (_viewer, type, id) => { if (!visible.has(`${type}:${id}`)) throw new Error("RECORD_NOT_FOUND"); },
    warn: () => undefined,
    ...extra,
  };
  return { repo, storage, audits, visible, deps };
}

function input(overrides: Partial<SentSnapshotInput> = {}): SentSnapshotInput {
  return {
    tenantId: "tenant_a",
    messageRef: "outbox_1",
    category: "MARKETING",
    record: { entityType: "LEAD", entityId: "lead_1" },
    subject: "Admissions open",
    html: `<p>Hello Asha</p><a href="https://crm.example/u/tok&amp;x=1">Unsubscribe</a>`,
    text: "Hello Asha\nUnsubscribe: https://crm.example/u/tok&x=1",
    headers: {
      from: "Acme Admissions <admissions@acme.com>",
      to: ["asha@example.com"],
      bcc: ["audit@acme.com"],
      replyTo: ["office@acme.com"],
      listUnsubscribe: "<https://crm.example/u/tok&x=1>, <mailto:unsub@acme.com>",
      listUnsubscribePost: "List-Unsubscribe=One-Click",
    },
    compliance: { unsubscribe: "ONE_CLICK", footerText: "Acme, 1 Main St", postalAddress: "1 Main St", consentBasis: "CONSENT", policyVersion: "2026-12" },
    template: { templateId: "tpl_1", versionId: "v3" },
    ...overrides,
  };
}

const admin = { id: "user_admin", tenantId: "tenant_a", isTenantAdmin: true };
const counselor = { id: "user_c", tenantId: "tenant_a", isTenantAdmin: false };
const otherAdmin = { id: "user_b", tenantId: "tenant_b", isTenantAdmin: true };

async function code(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    return error instanceof SnapshotError ? error.code : `other:${String(error)}`;
  }
  return "resolved";
}

describe("snapshot document", () => {
  it("is canonical: same input, same bytes and hash; no per-attempt fields", () => {
    const a = serializeSnapshot(buildSnapshotDocument(input()));
    const b = serializeSnapshot(buildSnapshotDocument(input({ createdBy: "someone_else" })));
    expect(a.sha256).toBe(b.sha256);
    expect(a.bytes.equals(b.bytes)).toBe(true);
    const doc = JSON.parse(a.bytes.toString("utf8"));
    expect(Object.keys(doc)).toEqual(["format", "version", "tenantId", "messageRef", "channel", "category", "subject", "html", "text", "headers", "compliance", "template", "attachments"]);
    expect(doc.headers.listUnsubscribePost).toBe("List-Unsubscribe=One-Click");
    expect(doc.attachments).toEqual([]);
    expect(JSON.stringify(doc)).not.toMatch(/createdBy|renderedAt|snapshotId/);
  });

  it("refuses attachments with a stable code, also as a standalone gate for WP-J", async () => {
    expect(() => assertNoAttachments([{ name: "brochure.pdf" }])).toThrow(SnapshotError);
    expect(() => assertNoAttachments([])).not.toThrow();
    expect(() => assertNoAttachments(null)).not.toThrow();
    const { deps, storage, repo } = setup();
    expect(await code(writeSentSnapshot(input({ attachments: [{ fileId: "f1" }] }), deps))).toBe("ATTACHMENTS_DISABLED");
    expect(storage.puts).toBe(0);
    expect(repo.rows.size).toBe(0);
  });

  it("refuses authentication content, header injection, missing unsubscribe and oversize", () => {
    const err = (fn: () => unknown) => { try { fn(); } catch (e) { return (e as SnapshotError).code; } return "ok"; };
    expect(err(() => buildSnapshotDocument(input({ category: "AUTHENTICATION" as never })))).toBe("SNAPSHOT_CATEGORY_NOT_ALLOWED");
    expect(err(() => buildSnapshotDocument(input({ subject: "Hi\r\nBcc: x@y.z" })))).toBe("SNAPSHOT_INVALID");
    expect(err(() => buildSnapshotDocument(input({ headers: { ...input().headers, from: "a@b.c\nX: y" } })))).toBe("SNAPSHOT_INVALID");
    expect(err(() => buildSnapshotDocument(input({ headers: { ...input().headers, listUnsubscribePost: null } })))).toBe("UNSUBSCRIBE_REQUIRED");
    expect(err(() => buildSnapshotDocument(input({ compliance: { unsubscribe: "NONE" }, headers: { from: "a@b.c", to: ["x@y.z"] } })))).toBe("UNSUBSCRIBE_REQUIRED");
    expect(err(() => buildSnapshotDocument(input({ category: "TRANSACTIONAL", compliance: { unsubscribe: "NONE" }, headers: { from: "a@b.c", to: ["x@y.z"] } })))).toBe("ok");
    expect(err(() => buildSnapshotDocument(input({ headers: { ...input().headers, to: [] } })))).toBe("SNAPSHOT_INVALID");
    expect(err(() => buildSnapshotDocument(input({ html: null, text: null })))).toBe("SNAPSHOT_INVALID");
    expect(err(() => serializeSnapshot(buildSnapshotDocument(input({ html: "x".repeat(MAX_SNAPSHOT_BYTES - 10) }))))).toBe("SNAPSHOT_TOO_LARGE");
    expect(err(() => buildSnapshotDocument(input({ tenantId: "" })))).toBe("TENANT_CONTEXT_REQUIRED");
  });

  it("keys live under the tenant prefix by UTC month and refuse path tricks", () => {
    expect(snapshotStorageKey("tenant_a", "AbCdEfGhIjKlMnOpQrStUvWx", new Date("2026-12-31T23:30:00Z"))).toBe("tenants/tenant_a/comm-snapshots/2026/12/AbCdEfGhIjKlMnOpQrStUvWx.enc");
    expect(() => snapshotStorageKey("../x", "AbCdEfGhIjKlMnOpQrStUvWx", new Date())).toThrow(SnapshotError);
    expect(() => snapshotStorageKey("tenant_a", "../../etc", new Date())).toThrow(SnapshotError);
  });
});

describe("writeSentSnapshot", () => {
  it("stores once and records hash, size, key, owner, message and a 2-year expiry", async () => {
    const { deps, storage, repo } = setup();
    const result = await writeSentSnapshot(input(), deps);
    expect(result.created).toBe(true);
    expect(result.storageKey).toMatch(/^tenants\/tenant_a\/comm-snapshots\/\d{4}\/\d{2}\/[A-Za-z0-9_-]{24}\.enc$/);
    const plain = serializeSnapshot(buildSnapshotDocument(input()));
    expect(result.sha256).toBe(plain.sha256);
    expect(result.byteSize).toBe(plain.bytes.length);
    const object = storage.objects.get(result.storageKey)!.toString("utf8");
    expect(object).toMatch(/^v2:ka:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$/);
    for (const needle of ["Admissions open", "asha@example.com", "Hello Asha", "crm.example", "tenant_a", "outbox_1"]) expect(object).not.toContain(needle);
    const row = repo.rows.get(result.snapshotId)!;
    expect(row.state).toBe("STORED");
    expect(row.tenantId).toBe("tenant_a");
    expect(row.messageRef).toBe("outbox_1");
    expect(row.contentKeyId).toBe("ka");
    expect(new Date(result.expiresAt).getTime() - new Date(result.createdAt).getTime()).toBe(730 * DAY);
  });

  it("is idempotent per message: same bytes return the existing snapshot without a second upload", async () => {
    const { deps, storage, repo } = setup();
    const first = await writeSentSnapshot(input(), deps);
    const again = await writeSentSnapshot(input(), deps);
    expect(again.created).toBe(false);
    expect(again.snapshotId).toBe(first.snapshotId);
    expect(again.storageKey).toBe(first.storageKey);
    expect(storage.puts).toBe(1);
    expect(repo.rows.size).toBe(1);
  });

  it("completes an interrupted attempt (PENDING) with the same key", async () => {
    const failing: SnapshotStorage = { ...new FakeStorage(), driver: () => "local", put: async () => { throw new Error("network"); }, get: async () => Buffer.alloc(0), remove: async () => undefined };
    const { deps, storage, repo } = setup();
    expect(await code(writeSentSnapshot(input(), { ...deps, storage: failing }))).toBe("SNAPSHOT_STORAGE_FAILED");
    const pending = [...repo.rows.values()][0];
    expect(pending.state).toBe("PENDING");
    const retried = await writeSentSnapshot(input(), deps);
    expect(retried.snapshotId).toBe(pending.id);
    expect(retried.storageKey).toBe(pending.storageKey);
    expect(storage.objects.has(pending.storageKey)).toBe(true);
    expect(repo.rows.get(pending.id)!.state).toBe("STORED");
  });

  it("refuses different content for the same message (the first snapshot is the record)", async () => {
    const { deps } = setup();
    await writeSentSnapshot(input(), deps);
    expect(await code(writeSentSnapshot(input({ subject: "Edited template" }), deps))).toBe("SNAPSHOT_CONFLICT");
    const dispatch = await readSentSnapshotForDispatch({ tenantId: "tenant_a", messageRef: "outbox_1" }, deps);
    expect(dispatch.document.subject).toBe("Admissions open");
  });

  it("refuses a storage driver that reports a different checksum", async () => {
    const { deps } = setup();
    const lying: SnapshotStorage = { driver: () => "s3", put: async () => ({ checksum: "0".repeat(64) }), get: async () => Buffer.alloc(0), remove: async () => undefined };
    expect(await code(writeSentSnapshot(input(), { ...deps, storage: lying }))).toBe("SNAPSHOT_STORAGE_FAILED");
  });

  it("removes its upload and reports EXPIRED when retention took the row meanwhile", async () => {
    const { deps, storage, repo } = setup();
    const racing: SnapshotStorage = {
      driver: () => "local",
      put: async (key, bytes) => {
        const out = await storage.put(key, bytes);
        for (const row of repo.rows.values()) Object.assign(row, { state: "DELETING", deleteClaimedAt: repo.now });
        return out;
      },
      get: k => storage.get(k),
      remove: k => storage.remove(k),
    };
    expect(await code(writeSentSnapshot(input(), { ...deps, storage: racing }))).toBe("SNAPSHOT_EXPIRED");
    expect(storage.objects.size).toBe(0);
  });
});

describe("readSentSnapshot", () => {
  it("returns the stored content, audited, with unsubscribe links neutralised", async () => {
    const { deps, audits } = setup();
    const written = await writeSentSnapshot(input(), deps);
    const read = await readSentSnapshot(admin, { snapshotId: written.snapshotId }, deps);
    expect(read.available).toBe(true);
    if (!read.available) return;
    expect(read.sha256).toBe(written.sha256);
    expect(read.content.subject).toBe("Admissions open");
    expect(read.content.headers.from).toBe("Acme Admissions <admissions@acme.com>");
    expect(read.content.headers.replyTo).toEqual(["office@acme.com"]);
    expect(read.content.headers.bcc).toEqual(["audit@acme.com"]);
    expect(JSON.stringify(read.content)).not.toContain("crm.example/u/tok");
    expect(read.content.html).toContain(`href="${REDACTED_UNSUBSCRIBE_LINK}"`);
    expect(read.content.headers.listUnsubscribe).toBe(`<${REDACTED_UNSUBSCRIBE_LINK}>, <${REDACTED_UNSUBSCRIBE_LINK}>`);
    expect(read.content.compliance.unsubscribe).toBe("ONE_CLICK");
    expect(audits).toEqual([{ action: "COMMUNICATION_SNAPSHOT_VIEWED", snapshotId: written.snapshotId, messageRef: "outbox_1", outcome: "VIEWED", viewer: "user_admin" }]);
  });

  it("detects a hash mismatch after decrypting and never returns the altered content", async () => {
    const warnings: string[] = [];
    const { deps, storage, audits, repo } = setup({ warn: msg => { warnings.push(msg); } });
    const written = await writeSentSnapshot(input(), deps);
    const row = repo.rows.get(written.snapshotId)!;
    // A validly sealed object (same workspace, same message) whose plaintext differs from the row's hash.
    const forged = serializeSnapshot(buildSnapshotDocument(input({ subject: "Forged" }))).bytes.toString("utf8");
    storage.objects.set(written.storageKey, Buffer.from(sealSecretV2(forged, snapshotSecretContext(row))));
    const read = await readSentSnapshot(admin, { messageRef: "outbox_1" }, deps);
    expect(read).toMatchObject({ available: false, reason: "INTEGRITY_FAILED" });
    expect(JSON.stringify(read)).not.toContain("Forged");
    expect(audits.at(-1)?.outcome).toBe("UNAVAILABLE_INTEGRITY_FAILED");
    expect(warnings).toContain("COMM_SNAPSHOT_INTEGRITY_FAILED");
    expect(await code(readSentSnapshotForDispatch({ tenantId: "tenant_a", messageRef: "outbox_1" }, deps))).toBe("SNAPSHOT_INTEGRITY_FAILED");
    storage.objects.delete(written.storageKey);
    expect(await readSentSnapshot(admin, { messageRef: "outbox_1" }, deps)).toMatchObject({ available: false, reason: "MISSING" });
  });

  it("is tenant-isolated: another workspace gets NOT_FOUND, same as a missing snapshot", async () => {
    const { deps, audits } = setup();
    const written = await writeSentSnapshot(input(), deps);
    await writeSentSnapshot(input({ tenantId: "tenant_b", messageRef: "outbox_1", subject: "B's own" }), deps);
    expect(await code(readSentSnapshot(otherAdmin, { snapshotId: written.snapshotId }, deps))).toBe("SNAPSHOT_NOT_FOUND");
    const own = await readSentSnapshot(otherAdmin, { messageRef: "outbox_1" }, deps);
    expect(own.available && own.content.subject).toBe("B's own");
    expect(await code(readSentSnapshotForDispatch({ tenantId: "tenant_b", messageRef: "outbox_1" }, deps))).toBe("resolved");
    expect(audits.filter(a => a.viewer === "user_b")).toHaveLength(1);
  });

  it("non-admins need the linked record; BCC hidden; record-less snapshots are admin-only", async () => {
    const { deps, visible } = setup();
    await writeSentSnapshot(input(), deps);
    const read = await readSentSnapshot(counselor, { messageRef: "outbox_1" }, deps);
    expect(read.available).toBe(true);
    if (read.available) expect(read.content.headers.bcc).toEqual([]);
    visible.clear();
    expect(await code(readSentSnapshot(counselor, { messageRef: "outbox_1" }, deps))).toBe("SNAPSHOT_NOT_FOUND");
    await writeSentSnapshot(input({ messageRef: "outbox_2", record: null }), deps);
    expect(await code(readSentSnapshot(counselor, { messageRef: "outbox_2" }, deps))).toBe("SNAPSHOT_NOT_FOUND");
    expect((await readSentSnapshot(admin, { messageRef: "outbox_2" }, deps)).available).toBe(true);
    expect(await code(readSentSnapshot({ id: "", tenantId: "tenant_a" }, { messageRef: "outbox_1" }, deps))).toBe("TENANT_CONTEXT_REQUIRED");
    expect(await code(readSentSnapshot(admin, {}, deps))).toBe("SNAPSHOT_INVALID");
  });

  it("shows an explicit unavailable state once expired, before and after the job ran", async () => {
    const { deps, repo } = setup();
    await writeSentSnapshot(input(), deps);
    repo.now += 731 * DAY;
    expect(await readSentSnapshot(admin, { messageRef: "outbox_1" }, deps)).toMatchObject({ available: false, reason: "EXPIRED" });
    await processSentSnapshotRetention({}, deps);
    expect(await readSentSnapshot(admin, { messageRef: "outbox_1" }, deps)).toMatchObject({ available: false, reason: "EXPIRED" });
    expect(await code(readSentSnapshotForDispatch({ tenantId: "tenant_a", messageRef: "outbox_1" }, deps))).toBe("SNAPSHOT_EXPIRED");
    expect(await code(writeSentSnapshot(input(), deps))).toBe("SNAPSHOT_EXPIRED");
  });
});

describe("processSentSnapshotRetention", () => {
  it("deletes expired objects in batches, marks rows, leaves live ones, and is idempotent", async () => {
    const { deps, storage, repo } = setup();
    for (let i = 0; i < 7; i += 1) await writeSentSnapshot(input({ messageRef: `old_${i}` }), deps);
    repo.now += 731 * DAY;
    const live = await writeSentSnapshot(input({ messageRef: "fresh" }), deps);
    const run = await processSentSnapshotRetention({ batchSize: 3, maxBatches: 10 }, deps);
    expect(run).toEqual({ claimed: 7, deleted: 7, failed: 0, batches: 3 });
    expect(storage.objects.size).toBe(1);
    expect(storage.objects.has(live.storageKey)).toBe(true);
    expect([...repo.rows.values()].filter(r => r.state === "DELETED")).toHaveLength(7);
    expect(await processSentSnapshotRetention({ batchSize: 3 }, deps)).toEqual({ claimed: 0, deleted: 0, failed: 0, batches: 0 });
  });

  it("stops at maxBatches and continues on the next run", async () => {
    const { deps, repo } = setup();
    for (let i = 0; i < 5; i += 1) await writeSentSnapshot(input({ messageRef: `m_${i}` }), deps);
    repo.now += 731 * DAY;
    expect(await processSentSnapshotRetention({ batchSize: 2, maxBatches: 1 }, deps)).toMatchObject({ claimed: 2, deleted: 2, batches: 1 });
    expect(await processSentSnapshotRetention({ batchSize: 2, maxBatches: 5 }, deps)).toMatchObject({ claimed: 3, deleted: 3 });
  });

  it("keeps a failed delete in DELETING with a code and retries it after the reclaim window", async () => {
    const { deps, storage, repo } = setup();
    const written = await writeSentSnapshot(input(), deps);
    repo.now += 731 * DAY;
    storage.failDeletes.add(written.storageKey);
    expect(await processSentSnapshotRetention({}, deps)).toMatchObject({ claimed: 1, deleted: 0, failed: 1 });
    expect(repo.rows.get(written.snapshotId)).toMatchObject({ state: "DELETING", lastErrorCode: "STORAGE_DELETE_FAILED" });
    expect(await processSentSnapshotRetention({}, deps)).toMatchObject({ claimed: 0 });
    storage.failDeletes.clear();
    repo.now += 16 * 60_000;
    expect(await processSentSnapshotRetention({}, deps)).toMatchObject({ claimed: 1, deleted: 1 });
    expect(storage.objects.size).toBe(0);
  });

  it("cleans abandoned PENDING rows and a workspace erase expires only that workspace", async () => {
    const { deps, storage, repo } = setup();
    const broken: SnapshotStorage = { driver: () => "local", put: async () => { throw new Error("down"); }, get: async () => Buffer.alloc(0), remove: async () => undefined };
    await code(writeSentSnapshot(input({ messageRef: "half" }), { ...deps, storage: broken }));
    await writeSentSnapshot(input({ messageRef: "a1" }), deps);
    await writeSentSnapshot(input({ tenantId: "tenant_b", messageRef: "b1" }), deps);
    repo.now += 2 * 3_600_000;
    expect(await processSentSnapshotRetention({}, deps)).toMatchObject({ claimed: 1, deleted: 1 });
    expect(await expireTenantSentSnapshots("tenant_a", deps)).toBe(1);
    expect(await processSentSnapshotRetention({}, deps)).toMatchObject({ claimed: 1, deleted: 1 });
    expect([...storage.objects.keys()]).toEqual([expect.stringMatching(/^tenants\/tenant_b\//)]);
  });
});

function emptyReport(): RewrapEntryReport {
  return { purpose: "comm_snapshot.content", table: "CommunicationSentSnapshot", rows: 0, values: {}, rewrapped: 0, rowsUpdated: 0, raced: 0, failed: [] };
}

describe("encryption before upload (owner decision 13 Dec)", () => {
  it("a wrong workspace or a wrong message fails closed as unavailable and is recorded", async () => {
    const { deps, storage } = setup();
    const a1 = await writeSentSnapshot(input(), deps);
    const a2 = await writeSentSnapshot(input({ messageRef: "outbox_2" }), deps);
    const b1 = await writeSentSnapshot(input({ tenantId: "tenant_b" }), deps);
    // Another workspace's object at B's key (same message id): G5 scope differs.
    storage.objects.set(b1.storageKey, storage.objects.get(a1.storageKey)!);
    expect(await readSentSnapshot(otherAdmin, { messageRef: "outbox_1" }, deps)).toMatchObject({ available: false, reason: "DECRYPT_FAILED" });
    expect(await code(readSentSnapshotForDispatch({ tenantId: "tenant_b", messageRef: "outbox_1" }, deps))).toBe("SNAPSHOT_INTEGRITY_FAILED");
    // Another message's object, same workspace: the message binding differs.
    storage.objects.set(a2.storageKey, storage.objects.get(a1.storageKey)!);
    expect(await readSentSnapshot(admin, { messageRef: "outbox_2" }, deps)).toMatchObject({ available: false, reason: "DECRYPT_FAILED" });
    expect(pendingSecretAccess().failures).toBeGreaterThanOrEqual(3); // each failure goes to the G5 access log
    // The untouched original still opens and is counted as a use.
    const usesBefore = pendingSecretAccess().uses;
    expect((await readSentSnapshot(admin, { messageRef: "outbox_1" }, deps)).available).toBe(true);
    expect(pendingSecretAccess().uses).toBeGreaterThanOrEqual(Math.max(1, usesBefore));
  });

  it("refuses plaintext and v1-sealed objects (v2 only, never downgraded)", async () => {
    const { deps, storage, repo } = setup();
    const written = await writeSentSnapshot(input(), deps);
    const plain = serializeSnapshot(buildSnapshotDocument(input())).bytes;
    storage.objects.set(written.storageKey, plain);
    expect(await readSentSnapshot(admin, { snapshotId: written.snapshotId }, deps)).toMatchObject({ available: false, reason: "DECRYPT_FAILED" });
    const legacy = explicitSecretKeyring({ current: "ka", keys: { ka: KEY_A }, legacyV1: "legacy-key-material-for-tests-only-0123456789" });
    const ctx = snapshotSecretContext(repo.rows.get(written.snapshotId)!);
    storage.objects.set(written.storageKey, Buffer.from(encryptSecretWith(plain.toString("utf8"), ctx, legacy, "v1")));
    setSecretKeyringForProcess(legacy);
    expect(await readSentSnapshot(admin, { snapshotId: written.snapshotId }, deps)).toMatchObject({ available: false, reason: "DECRYPT_FAILED" });
  });

  it("keeps idempotency and conflict on the plaintext hash although every seal is different", async () => {
    const { deps, storage, repo } = setup();
    const failing: SnapshotStorage = { driver: () => "local", put: async () => { throw new Error("down"); }, get: async () => Buffer.alloc(0), remove: async () => undefined };
    await code(writeSentSnapshot(input(), { ...deps, storage: failing }));
    const first = await writeSentSnapshot(input(), deps);
    const sealedOnce = storage.objects.get(first.storageKey)!.toString("utf8");
    expect(sealSecretV2("x", snapshotSecretContext(repo.rows.get(first.snapshotId)!))).not.toBe(sealSecretV2("x", snapshotSecretContext(repo.rows.get(first.snapshotId)!)));
    expect((await writeSentSnapshot(input(), deps)).created).toBe(false);
    expect(storage.objects.get(first.storageKey)!.toString("utf8")).toBe(sealedOnce);
    expect(await code(writeSentSnapshot(input({ subject: "Different" }), deps))).toBe("SNAPSHOT_CONFLICT");
  });

  it("rewrap: dry run counts per key id, apply re-seals under the current key, the old key can then go", async () => {
    const { deps, storage, repo } = setup();
    const a = await writeSentSnapshot(input(), deps);
    const b = await writeSentSnapshot(input({ tenantId: "tenant_b", messageRef: "m_b" }), deps);
    setSecretKeyringForProcess(keyringAB);
    const fresh = await writeSentSnapshot(input({ messageRef: "fresh" }), deps);
    expect(repo.rows.get(fresh.snapshotId)!.contentKeyId).toBe("kb");
    const dry = emptyReport();
    await rewrapSentSnapshots({ dryRun: true }, dry, deps);
    expect(dry).toMatchObject({ rows: 3, values: { ka: 2, kb: 1 }, rewrapped: 2, rowsUpdated: 0 });
    const onlyB = emptyReport();
    await rewrapSentSnapshots({ dryRun: true, tenantId: "tenant_b" }, onlyB, deps);
    expect(onlyB).toMatchObject({ rows: 1, values: { ka: 1 }, rewrapped: 1 });
    const before = storage.objects.get(a.storageKey)!.toString("utf8");
    const run = emptyReport();
    await rewrapSentSnapshots({ dryRun: false, batchSize: 1 }, run, deps);
    expect(run).toMatchObject({ rewrapped: 2, rowsUpdated: 2, raced: 0, failed: [] });
    expect(storage.objects.get(a.storageKey)!.toString("utf8")).toMatch(/^v2:kb:/);
    expect(storage.objects.get(a.storageKey)!.toString("utf8")).not.toBe(before);
    expect(repo.rows.get(a.snapshotId)!.contentKeyId).toBe("kb");
    const again = emptyReport();
    await rewrapSentSnapshots({ dryRun: true }, again, deps);
    expect(again).toMatchObject({ values: { kb: 3 }, rewrapped: 0 });
    setSecretKeyringForProcess(keyringBOnly);
    expect((await readSentSnapshot(admin, { snapshotId: a.snapshotId }, deps)).available).toBe(true);
    expect((await readSentSnapshot(otherAdmin, { snapshotId: b.snapshotId }, deps)).available).toBe(true);
  });

  it("rewrap never overwrites what it can't open, finishes a half-done row, and undoes its write on a retention race", async () => {
    const { deps, storage, repo } = setup();
    const bad = await writeSentSnapshot(input({ messageRef: "bad" }), deps);
    const half = await writeSentSnapshot(input({ messageRef: "half" }), deps);
    const racing = await writeSentSnapshot(input({ messageRef: "race" }), deps);
    const unreadable = storage.objects.get(half.storageKey)!; // sealed for "half", not for "bad"
    storage.objects.set(bad.storageKey, unreadable);
    setSecretKeyringForProcess(keyringAB);
    // "half": object already re-sealed under kb (a run stopped before the row update).
    const halfRow = repo.rows.get(half.snapshotId)!;
    const plain = serializeSnapshot(buildSnapshotDocument(input({ messageRef: "half" }))).bytes.toString("utf8");
    storage.objects.set(half.storageKey, Buffer.from(sealSecretV2(plain, snapshotSecretContext(halfRow))));
    const report = emptyReport();
    await rewrapSentSnapshots({ dryRun: false, beforeUpdate: async (_p, id) => {
      if (id === racing.snapshotId) Object.assign(repo.rows.get(id)!, { state: "DELETING", deleteClaimedAt: repo.now });
    } }, report, deps);
    expect(report.failed).toEqual([{ id: bad.snapshotId, tenantId: "tenant_a", column: "storageKey", field: null, code: "SECRET_DECRYPT_FAILED" }]);
    expect(storage.objects.get(bad.storageKey)!.equals(unreadable)).toBe(true);
    expect(repo.rows.get(bad.snapshotId)!.contentKeyId).toBe("ka");
    expect(repo.rows.get(half.snapshotId)!.contentKeyId).toBe("kb");
    expect(report).toMatchObject({ rewrapped: 1, rowsUpdated: 1, raced: 1 });
    expect(storage.objects.has(racing.storageKey)).toBe(false);
  });

  it("is registered as a G5 object-store location for the rewrap job", () => {
    const entry = SECRET_LOCATIONS.find(item => item.purpose === "comm_snapshot.content");
    expect(entry).toMatchObject({ location: "comm_sent_snapshot", table: "CommunicationSentSnapshot", shape: { kind: "object-store", keyIdColumn: "contentKeyId" }, tenantColumn: "tenantId", reveal: "never" });
    expect(entry?.rewrap).not.toBe(false);
    const rewrapSource = readFileSync("src/lib/server/secret-rewrap.ts", "utf8");
    expect(rewrapSource).toMatch(/comm_sent_snapshot: async \(\) => \(await import\("@\/lib\/server\/comm-sent-snapshots"\)\)\.rewrapSentSnapshots/);
  });
});

describe("migration 0185", () => {
  const sql = readFileSync("migrations/0185_communication_sent_snapshots.sql", "utf8");
  const code0185 = sql.replace(/--.*$/gm, "");
  it("is idempotent, additive, forced RLS, explicit grants, house timeouts, no role creation", () => {
    expect(code0185).toContain("set local lock_timeout = '5s';");
    expect(code0185).toContain("set local statement_timeout = '60s';");
    expect(code0185).toMatch(/create table if not exists public\."CommunicationSentSnapshot"/);
    expect(code0185.match(/create index if not exists/g)).toHaveLength(3);
    expect(code0185).toContain("force row level security");
    expect(code0185).toContain(`revoke all on table public."CommunicationSentSnapshot" from public`);
    expect(code0185).toMatch(/grant select, insert, update on table public\."CommunicationSentSnapshot" to crm_app/);
    expect(code0185).not.toMatch(/\b(create|alter)\s+role\b|\bpassword\b|security definer|comm_service/i);
    expect(code0185).toMatch(/"attachmentCount" integer not null default 0 check \("attachmentCount" = 0\)/);
    expect(code0185).toMatch(/"contentEncryption" text not null default 'G5_V2' check \("contentEncryption" = 'G5_V2'\)/);
    expect(code0185).toMatch(/"contentKeyId" text not null/);
    expect(code0185).toContain("\\.enc$'");
    expect(code0185).not.toMatch(/references public\."Tenant"/);
  });
});
