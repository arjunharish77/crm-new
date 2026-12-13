import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ lookup: vi.fn(), list: vi.fn() }));
vi.mock("@/lib/db/query", () => ({ queryOneAsSystem: db.lookup, queryAsSystem: db.list }));
vi.mock("@/lib/db/pool", () => ({ getPool: () => { throw new Error("no pool in unit tests"); } }));

import {
  isSecretFieldName,
  PLATFORM_AUDIT_ACTIONS,
  preparePlatformAuditRow,
  redactPlatformAuditSnapshot,
  writePlatformAuditRow,
  type PlatformAuditEntry,
} from "@/lib/server/platform-audit";
import { listPlatformAuditRows, parsePlatformAuditQuery, encodePlatformAuditCursor } from "@/lib/server/platform-audit-read";
import { runWithTenantContext } from "@/lib/db/tenant-context";
import type { Queryable } from "@/lib/db/query";

const admin = { kind: "PLATFORM_ADMIN" as const, userId: "admin-1" };
const entry = (overrides: Partial<PlatformAuditEntry> = {}): PlatformAuditEntry => ({
  actor: admin,
  action: "TENANT_ENVIRONMENT_CHANGED",
  target: { type: "TENANT", id: "t-1", tenantId: "t-1" },
  after: { environment: "SANDBOX" },
  channel: "HTTP",
  ...overrides,
});

function fakeClient(scope = "") {
  const calls: { sql: string; values?: unknown[] }[] = [];
  const client = {
    calls,
    query: vi.fn(async (sql: string, values?: unknown[]) => {
      calls.push({ sql, values });
      if (sql.includes("current_setting('app.tenant_id'")) return { rows: [{ tenant: scope }] };
      return { rows: [], rowCount: 1 };
    }),
  };
  return client as unknown as Queryable & { calls: typeof calls };
}

describe("platform audit registry", () => {
  it("every action code has the stable uppercase format and a field allowlist", () => {
    for (const [action, rule] of Object.entries(PLATFORM_AUDIT_ACTIONS)) {
      expect(action).toMatch(/^[A-Z][A-Z0-9_]{2,79}$/);
      expect(Array.isArray(rule.fields)).toBe(true);
    }
    // The membership action is written only by the database trigger.
    expect(PLATFORM_AUDIT_ACTIONS.PLATFORM_ADMIN_MEMBERSHIP_CHANGED.actors).toEqual([]);
  });

  it("refuses unknown actions, wrong actors, missing reasons and tenant rule violations", () => {
    expect(() => preparePlatformAuditRow(entry({ action: "MADE_UP_ACTION" }))).toThrow("PLATFORM_AUDIT_ACTION_UNKNOWN");
    expect(() => preparePlatformAuditRow(entry({ action: "toString" }))).toThrow("PLATFORM_AUDIT_ACTION_UNKNOWN");
    expect(() => preparePlatformAuditRow(entry({ actor: { kind: "ANONYMOUS" } }))).toThrow("PLATFORM_AUDIT_ACTOR_NOT_ALLOWED");
    expect(() => preparePlatformAuditRow(entry({ action: "PLATFORM_ADMIN_MEMBERSHIP_CHANGED", target: { type: "PLATFORM_ADMIN" } }))).toThrow("PLATFORM_AUDIT_ACTOR_NOT_ALLOWED");
    expect(() => preparePlatformAuditRow(entry({ action: "TENANT_SUSPENDED", reason: "  " }))).toThrow("PLATFORM_AUDIT_REASON_REQUIRED");
    expect(() => preparePlatformAuditRow(entry({ target: { type: "TENANT", id: "t-1" } }))).toThrow("PLATFORM_AUDIT_TENANT_REQUIRED");
    expect(() => preparePlatformAuditRow(entry({ action: "PLATFORM_SECURITY_SETTINGS_CHANGED", target: { type: "PLATFORM_SETTINGS", tenantId: "t-1" } }))).toThrow("PLATFORM_AUDIT_TENANT_FORBIDDEN");
    expect(() => preparePlatformAuditRow(entry({ target: { type: "lower-case", tenantId: "t-1" } }))).toThrow("PLATFORM_AUDIT_TARGET_INVALID");
    expect(() => preparePlatformAuditRow(entry({ channel: "EMAIL" as never }))).toThrow("PLATFORM_AUDIT_CHANNEL_INVALID");
    expect(() => preparePlatformAuditRow(entry({ outcome: "MAYBE" as never }))).toThrow("PLATFORM_AUDIT_OUTCOME_INVALID");
    expect(() => preparePlatformAuditRow(entry({ actor: { kind: "PLATFORM_ADMIN", userId: "" } }))).toThrow("FORBIDDEN");
  });

  it("allows SYSTEM only for registered jobs on actions that list it", () => {
    const created = { action: "TENANT_CREATED", target: { type: "TENANT", id: "t-1", tenantId: "t-1" } };
    expect(preparePlatformAuditRow(entry({ ...created, actor: { kind: "SYSTEM", job: "tenant-provisioning-script" } })).actorLabel).toBe("tenant-provisioning-script");
    expect(() => preparePlatformAuditRow(entry({ ...created, actor: { kind: "SYSTEM", job: "anything" } }))).toThrow("PLATFORM_AUDIT_ACTOR_NOT_ALLOWED");
    expect(() => preparePlatformAuditRow(entry({ actor: { kind: "SYSTEM", job: "tenant-provisioning-script" } }))).toThrow("PLATFORM_AUDIT_ACTOR_NOT_ALLOWED");
  });

  it("keeps only valid source addresses and takes the request id from the context", async () => {
    expect(preparePlatformAuditRow(entry({ sourceIp: "203.0.113.4" })).sourceIp).toBe("203.0.113.4");
    expect(preparePlatformAuditRow(entry({ sourceIp: "not an ip" })).sourceIp).toBeNull();
    await runWithTenantContext({ tenantId: null, userId: null, roleId: null, requestId: "req-9" }, async () => {
      expect(preparePlatformAuditRow(entry()).requestId).toBe("req-9");
    });
  });
});

describe("platform audit redaction", () => {
  it("drops unlisted fields and secret-looking names at every depth", () => {
    const fields = ["minPasswordLength", "mfaEnforcementMode", "settings"];
    const redacted = redactPlatformAuditSnapshot({
      minPasswordLength: 12, mfaEnforcementMode: "REQUIRED_ALL", password: "x", passwordHash: "h", resetToken: "t", mfaSecret: "m", apiSecret: "s", unknownField: "u",
      settings: { signingKey: "k", backupCodes: ["1"], otp: "1", label: "kept", deep: [{ authorization: "Bearer x", ok: true }] },
    }, fields);
    expect(redacted).toEqual({ minPasswordLength: 12, mfaEnforcementMode: "REQUIRED_ALL", settings: { label: "kept", deep: [{ ok: true }] } });
    expect(redactPlatformAuditSnapshot({ password: "x" }, ["password"])).toBeNull();
    expect(redactPlatformAuditSnapshot(null, fields)).toBeNull();
  });

  it("treats policy settings as rules, not secrets", () => {
    for (const name of ["minPasswordLength", "passwordExpiryDays", "preventPasswordReuse", "mfaEnforcementMode", "mfaGracePeriodDays", "moduleKey", "key"]) expect(isSecretFieldName(name)).toBe(false);
    for (const name of ["password", "newPassword", "passwordHash", "tokenHash", "resetToken", "mfaSecret", "mfa_code", "apiKey", "privateKey", "signingKey", "backupCodes", "otp", "sealedSecret", "cookie", "authorization", "credentials", "signature"]) expect(isSecretFieldName(name)).toBe(true);
  });

  it("refuses oversize snapshots and metadata instead of truncating evidence", () => {
    const big = Array.from({ length: 200 }, () => "x".repeat(120));
    expect(() => preparePlatformAuditRow(entry({ action: "SIGN_IN_NETWORKS_CHANGED", after: { allowedIpRanges: big } }))).toThrow("PLATFORM_AUDIT_SNAPSHOT_TOO_LARGE");
    expect(() => preparePlatformAuditRow(entry({ metadata: { list: Array.from({ length: 200 }, () => "y".repeat(60)) } }))).toThrow("PLATFORM_AUDIT_SNAPSHOT_TOO_LARGE");
  });
});

describe("writePlatformAuditRow", () => {
  beforeEach(() => { db.lookup.mockReset(); db.list.mockReset(); delete process.env.ENFORCE_TENANT_RLS; });

  it("rechecks the saved membership, records its id and inserts without RETURNING", async () => {
    db.lookup.mockResolvedValue({ id: "membership-1" });
    const client = fakeClient("t-1");
    const id = await writePlatformAuditRow(client, entry());
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(db.lookup).toHaveBeenCalledWith(expect.stringContaining('p."isActive" = true'), ["admin-1"], client);
    const insert = client.calls.find(call => call.sql.includes('insert into "PlatformAuditLog"'))!;
    expect(insert.sql).not.toMatch(/returning/i);
    expect(insert.values?.slice(1, 4)).toEqual(["PLATFORM_ADMIN", "admin-1", "membership-1"]);
  });

  it("uses the restricted path's separate authority read, or the caller's held owner client", async () => {
    process.env.ENFORCE_TENANT_RLS = "true";
    db.lookup.mockResolvedValue({ id: "m" });
    const client = fakeClient("t-1");
    await writePlatformAuditRow(client, entry());
    expect(db.lookup.mock.calls[0]).toHaveLength(2);
    const held = fakeClient();
    await writePlatformAuditRow(client, entry(), { authorityClient: held });
    expect(db.lookup.mock.calls[1][2]).toBe(held);
  });

  it("denies a forged or revoked actor before writing", async () => {
    db.lookup.mockResolvedValue(null);
    const client = fakeClient("t-1");
    await expect(writePlatformAuditRow(client, entry())).rejects.toThrow("FORBIDDEN");
    const platformClient = fakeClient("");
    await expect(writePlatformAuditRow(platformClient, entry({ actor: { kind: "USER", userId: "u" }, action: "PLATFORM_SIGN_IN", target: { type: "USER", id: "u" } }))).rejects.toThrow("FORBIDDEN");
    expect(db.lookup).toHaveBeenLastCalledWith(expect.stringContaining('u."tenantId" is null'), ["u"], platformClient);
    expect([...client.calls, ...platformClient.calls].some(call => call.sql.includes("insert"))).toBe(false);
  });

  it("refuses a workspace-scoped client for global actions or another workspace", async () => {
    db.lookup.mockResolvedValue({ id: "m" });
    await expect(writePlatformAuditRow(fakeClient("t-1"), entry({ action: "PLATFORM_SECURITY_SETTINGS_CHANGED", target: { type: "PLATFORM_SETTINGS" } }))).rejects.toThrow("PLATFORM_AUDIT_SCOPE_INVALID");
    await expect(writePlatformAuditRow(fakeClient("t-2"), entry())).rejects.toThrow("PLATFORM_AUDIT_SCOPE_INVALID");
    // Scope refusals happen before any membership read.
    expect(db.lookup).not.toHaveBeenCalled();
    await expect(writePlatformAuditRow(fakeClient(""), entry({ action: "PLATFORM_SECURITY_SETTINGS_CHANGED", target: { type: "PLATFORM_SETTINGS" } }))).resolves.toBeTruthy();
  });

  it("requires a client: there is no hidden standalone pool write", async () => {
    await expect(writePlatformAuditRow(undefined as never, entry())).rejects.toThrow("PLATFORM_AUDIT_CLIENT_REQUIRED");
  });
});

describe("platform audit reader query", () => {
  beforeEach(() => db.list.mockReset());

  it("validates filters and limits", () => {
    expect(parsePlatformAuditQuery(new URLSearchParams())).toEqual({ limit: 50 });
    const parsed = parsePlatformAuditQuery(new URLSearchParams({ action: "tenant_suspended", outcome: "denied", targetTenantId: "t-1", limit: "100", from: "2026-12-01", to: "2026-12-13T00:00:00Z" }));
    expect(parsed).toMatchObject({ action: "TENANT_SUSPENDED", outcome: "DENIED", targetTenantId: "t-1", limit: 100 });
    for (const [key, value] of [["limit", "0"], ["limit", "101"], ["limit", "abc"], ["action", "drop table"], ["outcome", "MAYBE"], ["targetTenantId", "x".repeat(201)], ["from", "yesterday"], ["cursor", "not-a-cursor"]]) {
      expect(() => parsePlatformAuditQuery(new URLSearchParams({ [key]: value }))).toThrow(`PLATFORM_AUDIT_QUERY_INVALID:${key}`);
    }
    expect(() => parsePlatformAuditQuery(new URLSearchParams({ from: "2026-12-13", to: "2026-12-01" }))).toThrow("PLATFORM_AUDIT_QUERY_INVALID:to");
  });

  it("keeps microsecond cursors and pages newest first with one extra row", async () => {
    const cursor = encodePlatformAuditCursor({ occurredAtCursor: "2026-12-13T05:00:00.123456Z", id: "row-9" });
    expect(parsePlatformAuditQuery(new URLSearchParams({ cursor })).cursor).toEqual({ occurredAt: "2026-12-13T05:00:00.123456Z", id: "row-9" });
    db.list.mockResolvedValue([
      { id: "a", occurredAtCursor: "2026-12-13T05:00:03.000001Z" },
      { id: "b", occurredAtCursor: "2026-12-13T05:00:02.000001Z" },
      { id: "c", occurredAtCursor: "2026-12-13T05:00:01.000001Z" },
    ]);
    const page = await listPlatformAuditRows({ limit: 2, action: "TENANT_SUSPENDED", cursor: { occurredAt: "2026-12-13T05:00:04Z", id: "z" } });
    expect(page.data.map(row => row.id)).toEqual(["a", "b"]);
    expect(page.data[0]).not.toHaveProperty("occurredAtCursor");
    expect(parsePlatformAuditQuery(new URLSearchParams({ cursor: page.nextCursor! })).cursor).toEqual({ occurredAt: "2026-12-13T05:00:02.000001Z", id: "b" });
    const [sql, values] = db.list.mock.calls[0];
    expect(sql).toContain('order by a."occurredAt" desc, a.id desc');
    expect(sql).toContain('(a."occurredAt", a.id) < (');
    expect(values).toEqual(["TENANT_SUSPENDED", "2026-12-13T05:00:04Z", "z", 3]);
    db.list.mockResolvedValue([{ id: "a", occurredAtCursor: "2026-12-13T05:00:03Z" }]);
    expect((await listPlatformAuditRows({ limit: 2 })).nextCursor).toBeNull();
  });
});
