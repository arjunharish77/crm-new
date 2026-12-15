import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// G5 §3.5 (owner decision Q5 = A): the secret access log. Hourly use counters, one row per failure
// plus a platform alert, REVEAL and CREDENTIAL_CHANGED rows. Rows never hold a value or ciphertext.
const db = vi.hoisted(() => ({ inserts: [] as unknown[][], fail: false, alerts: [] as unknown[], audits: [] as unknown[], tenantAudits: [] as unknown[] }));
vi.mock("@/lib/db/query", () => ({
  executeAsSystem: vi.fn(async (_sql: string, values: unknown[]) => {
    if (db.fail) throw new Error("connection refused");
    db.inserts.push(JSON.parse(String(values[0])));
    return 1;
  }),
}));
vi.mock("@/lib/db/transaction", () => ({ withTransaction: vi.fn(async (_ctx: unknown, work: (tx: unknown) => unknown) => work({})) }));
vi.mock("@/lib/server/platform-alert-outbox", async () => {
  const { parsePlatformAlert } = await import("@/lib/server/platform-alert-contract");
  return { enqueuePlatformAlert: vi.fn(async (tenantId: string, payload: unknown) => { db.alerts.push({ tenantId, payload: parsePlatformAlert(payload) }); }) };
});
vi.mock("@/lib/server/platform-audit", () => ({ writePlatformAuditStandalone: vi.fn(async (entry: unknown) => { db.audits.push(entry); return "id"; }) }));
vi.mock("@/lib/server/audit-write", () => ({ writeAuditRow: vi.fn(async (user: unknown, row: unknown) => { db.tenantAudits.push({ user, row }); return "id"; }) }));

import {
  flushSecretAccess, noteSecretFailure, noteSecretUse, pendingSecretAccess, recordCredentialChange, recordSecretReveal, resetSecretAccessBuffer,
} from "@/lib/server/secret-access";
import { decryptSecretAtRest, encryptSecretAtRest } from "@/lib/server/secret-encryption";

const CTX = { purpose: "api_key.secret" as const, tenantId: "tenant-a", ref: "credref:api_key:key-1" };

beforeEach(() => {
  resetSecretAccessBuffer();
  db.inserts.length = 0;
  db.alerts.length = 0;
  db.audits.length = 0;
  db.tenantAudits.length = 0;
  db.fail = false;
});
afterEach(() => vi.useRealTimers());

describe("secret access log", () => {
  it("counts uses per hour, credential, purpose, key and principal, and flushes them in one insert", async () => {
    const sealed = encryptSecretAtRest("plain-value-marker", CTX);
    for (let i = 0; i < 5; i++) decryptSecretAtRest(sealed, CTX);
    noteSecretUse({ ...CTX, ref: "credref:api_key:key-2" }, "v1");
    expect(pendingSecretAccess().uses).toBe(2);
    expect(await flushSecretAccess()).toBe(2);
    const rows = db.inserts[0] as Array<Record<string, unknown>>;
    expect(rows.find((row) => row.credentialRef === "credref:api_key:key-1")).toMatchObject({
      action: "DECRYPT_USE", count: 5, purpose: "api_key.secret", tenantId: "tenant-a", keyId: "v1", principalKind: "job", errorCode: null,
    });
    expect(String((rows[0] as Record<string, unknown>).periodStart)).toMatch(/T\d\d:00:00\.000Z$/);
    expect(JSON.stringify(db.inserts)).not.toContain("plain-value-marker");
    expect(JSON.stringify(db.inserts)).not.toContain(sealed);
    expect(await flushSecretAccess()).toBe(0);
  });

  it("folds failures per credential and minute, and raises one platform alert per workspace/purpose/code per hour", async () => {
    noteSecretFailure(CTX, "k1", "SECRET_DECRYPT_FAILED");
    noteSecretFailure(CTX, "k1", "SECRET_DECRYPT_FAILED");
    noteSecretFailure({ purpose: "user.mfa_secret", tenantId: null, ref: "credref:user_mfa:u1" }, null, "SECRET_KEY_RETIRED");
    await flushSecretAccess();
    const rows = db.inserts[0] as Array<Record<string, unknown>>;
    expect(rows.filter((row) => row.action === "DECRYPT_FAILED").map((row) => row.count).sort()).toEqual([1, 2]);
    expect(db.alerts).toHaveLength(1);
    expect(db.alerts[0]).toMatchObject({ tenantId: "tenant-a", payload: { kind: "SECRET_DECRYPT_FAILED", data: { purpose: "api_key.secret", code: "SECRET_DECRYPT_FAILED", keyId: "k1" } } });
    // Platform scope goes to the B21 platform audit instead.
    expect(db.audits).toEqual([expect.objectContaining({ action: "SECRET_DECRYPT_FAILED", actor: { kind: "SYSTEM", job: "secret-access-monitor" } })]);
    noteSecretFailure(CTX, "k1", "SECRET_DECRYPT_FAILED");
    await flushSecretAccess();
    expect(db.alerts).toHaveLength(1);
  });

  it("a flood of failures against one unreadable credential writes at most two rows per minute (review M3)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-13T10:00:05Z"));
    for (let i = 0; i < 200; i++) noteSecretFailure(CTX, "k1", "SECRET_DECRYPT_FAILED");
    await flushSecretAccess();
    for (let i = 0; i < 300; i++) noteSecretFailure(CTX, "k1", "SECRET_DECRYPT_FAILED");
    await flushSecretAccess(); // same minute: counted, not written yet
    await flushSecretAccess({ final: true });
    const rows = db.inserts.flat() as Array<Record<string, unknown>>;
    expect(rows.map((row) => row.count)).toEqual([200, 300]);
    expect(pendingSecretAccess().failures).toBe(0);
  });

  it("keeps rows for the next flush when the database is unavailable", async () => {
    noteSecretFailure(CTX, "k1", "SECRET_DECRYPT_FAILED");
    noteSecretUse(CTX, "k1");
    db.fail = true;
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(flushSecretAccess()).rejects.toThrow();
    errors.mockRestore();
    expect(pendingSecretAccess()).toMatchObject({ uses: 1, failures: 1 });
    db.fail = false;
    expect(await flushSecretAccess()).toBe(2);
  });

  it("drops an unsafe credential reference rather than storing arbitrary text", async () => {
    noteSecretUse({ ...CTX, ref: "v1:aaaa:bbbb:cccc" }, "v1");
    await flushSecretAccess();
    expect((db.inserts[0] as Array<Record<string, unknown>>)[0].credentialRef).toBeNull();
  });

  it("recordSecretReveal writes a REVEAL access row and a tenant AuditLog row with names only", async () => {
    await recordSecretReveal({ actor: { id: "user-1", tenantId: "tenant-a" }, purpose: "telephony.webhook_secret", tenantId: "tenant-a", rowId: "setting-1", field: "webhookSecret", reason: "reveal" });
    expect(db.inserts[0]).toEqual([expect.objectContaining({ action: "REVEAL", principalKind: "user", principalId: "user-1", credentialRef: "credref:telephony:setting-1", purpose: "telephony.webhook_secret" })]);
    expect(db.tenantAudits).toEqual([{ user: expect.objectContaining({ id: "user-1", tenantId: "tenant-a" }), row: expect.objectContaining({ action: "REVEAL", entityType: "CREDENTIAL", entityId: "credref:telephony:setting-1", extraMetadata: { purpose: "telephony.webhook_secret", field: "webhookSecret", reason: "reveal" } }) }]);
    await recordSecretReveal({ actor: { id: "user-1", tenantId: "tenant-a" }, purpose: "telephony.webhook_secret", tenantId: "tenant-a", rowId: "setting-1", reason: "rotate", auditLog: false });
    expect(db.tenantAudits).toHaveLength(1);
    await expect(recordSecretReveal({ actor: { id: "user-1", tenantId: "tenant-a" }, purpose: "nope" as never, tenantId: "tenant-a", rowId: "s", reason: "reveal" })).rejects.toThrow("SECRET_PURPOSE_UNREGISTERED");
    db.fail = true;
    await expect(recordSecretReveal({ actor: { id: "user-1", tenantId: "tenant-a" }, purpose: "telephony.webhook_secret", tenantId: "tenant-a", rowId: "setting-1", reason: "reveal" })).rejects.toThrow();
  });

  it("recordCredentialChange writes CREDENTIAL_CHANGED / CREDENTIAL_ROTATED with field names only", async () => {
    await recordCredentialChange({ actor: { id: "user-1", tenantId: "tenant-a" }, purpose: "comm_provider.secret_config", tenantId: "tenant-a", rowId: "p-1", fields: ["password"] });
    await recordCredentialChange({ actor: { id: "user-1", tenantId: "tenant-a" }, purpose: "api_key.secret", tenantId: "tenant-a", rowId: "k-1", fields: ["secret"], rotated: true });
    expect(db.tenantAudits.map((entry) => (entry as { row: { action: string } }).row.action)).toEqual(["CREDENTIAL_CHANGED", "CREDENTIAL_ROTATED"]);
    expect((db.tenantAudits[0] as { row: unknown }).row).toMatchObject({ entityId: "credref:comm_provider:p-1", extraMetadata: { purpose: "comm_provider.secret_config", fields: ["password"] } });
  });
});
