import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Communications P1 WP-12A, P1-4.2: requestPasswordResetByEmail behind PLATFORM_AUTH_EMAIL_ROUTE.
// Default (unset/smtp): today's path exactly (direct SMTP send, no intent). intent: token + intent in
// one owner transaction through the producer, the older link's queued intent cancelled, no direct
// SMTP send from the reset code, the raw token only inside the rendered email. Real PostgreSQL in
// scripts/comm-platform-producer-check.ts.
const mocks = vi.hoisted(() => ({
  queryOneAsSystem: vi.fn(),
  executeAsSystem: vi.fn(async () => 1),
  sendSystemEmail: vi.fn(async () => undefined),
  isSystemEmailConfigured: vi.fn(() => true),
  createAuditLog: vi.fn(async () => undefined),
  recordPlatformAuditBestEffort: vi.fn(async () => undefined),
  tx: { queries: [] as Array<{ sql: string; params: unknown[] }>, query: vi.fn() },
  enqueued: [] as Array<{ key: string; request: unknown }>,
  cancelled: [] as string[],
  ownTransaction: vi.fn(),
}));

vi.mock("@/lib/db/query", () => ({
  query: vi.fn(async () => []), queryOne: vi.fn(async () => null), execute: vi.fn(async () => 0),
  queryAsSystem: vi.fn(async () => []), queryOneAsSystem: mocks.queryOneAsSystem, executeAsSystem: mocks.executeAsSystem,
}));
vi.mock("@/lib/db/transaction", () => ({ withTransaction: vi.fn() }));
vi.mock("@/lib/server/system-email", () => ({ sendSystemEmail: mocks.sendSystemEmail, isSystemEmailConfigured: mocks.isSystemEmailConfigured, appBaseUrl: () => "https://app.unnatify.test", emailLogoHtml: () => "" }));
vi.mock("@/lib/server/crm", () => ({ createAuditLog: mocks.createAuditLog }));
vi.mock("@/lib/server/platform-audit", () => ({ recordPlatformAuditBestEffort: mocks.recordPlatformAuditBestEffort, writePlatformAuditRow: vi.fn() }));
vi.mock("@/lib/server/notifications", () => ({ createUserNotificationForActor: vi.fn() }));
vi.mock("@/lib/server/sessions", () => ({ revokeAllSessionsForUser: vi.fn(), revokeAllOtherSessions: vi.fn() }));
vi.mock("@/lib/server/security-policy", () => ({ getEffectiveSecurityPolicy: vi.fn(), getEffectiveSecurityPolicyForAuthUser: vi.fn() }));
vi.mock("@/lib/server/comm-platform-producer", async (importActual) => {
  const actual = await importActual<typeof import("@/lib/server/comm-platform-producer")>();
  return { ...actual, enqueuePlatformEmailInOwnTransaction: mocks.ownTransaction };
});

import { requestPasswordResetByEmail } from "@/lib/server/password-policy";

const USER = { id: "user-1", tenantId: "tenant-1", name: "Ravi", status: "ACTIVE", tenantStatus: "ACTIVE" };

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("APP_URL", "https://app.unnatify.test");
  mocks.isSystemEmailConfigured.mockReturnValue(true);
  mocks.queryOneAsSystem.mockResolvedValue(USER);
  mocks.tx.queries = [];
  mocks.enqueued = [];
  mocks.cancelled = [];
  mocks.tx.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
    mocks.tx.queries.push({ sql, params });
    if (sql.includes('update "PasswordResetToken"')) return { rows: [{ id: "older-token" }], rowCount: 1 };
    return { rows: [], rowCount: 1 };
  });
  const producer = {
    name: "recording",
    async enqueue(_tx: unknown, request: { idempotencyKey: string }) {
      mocks.enqueued.push({ key: request.idempotencyKey, request });
      return { route: "INTENT", initialStatus: "QUEUED", afterCommit: async () => ({ status: "QUEUED" }) };
    },
    async cancel(_tx: unknown, key: string) { mocks.cancelled.push(key); },
  };
  mocks.ownTransaction.mockImplementation(async (work: (tx: unknown, p: unknown) => Promise<{ afterCommit: () => Promise<unknown> } | null>) => {
    const handoff = await work(mocks.tx, producer);
    return handoff ? handoff.afterCommit() : null;
  });
});
afterEach(() => vi.unstubAllEnvs());

describe("requestPasswordResetByEmail and PLATFORM_AUTH_EMAIL_ROUTE", () => {
  it("default: today's direct SMTP path, no intent", async () => {
    await requestPasswordResetByEmail("Ravi@Example.test");
    expect(mocks.ownTransaction).not.toHaveBeenCalled();
    expect(mocks.executeAsSystem).toHaveBeenCalledTimes(2); // end earlier links, insert the new one
    expect(mocks.sendSystemEmail).toHaveBeenCalledTimes(1);
    expect(mocks.sendSystemEmail).toHaveBeenCalledWith(expect.objectContaining({ to: "ravi@example.test" }));
  });

  it("intent: token and intent in one owner transaction, older queued link cancelled, no direct SMTP send", async () => {
    vi.stubEnv("PLATFORM_AUTH_EMAIL_ROUTE", "intent");
    await requestPasswordResetByEmail("Ravi@Example.test");
    expect(mocks.ownTransaction).toHaveBeenCalledTimes(1);
    expect(mocks.executeAsSystem).not.toHaveBeenCalled();
    expect(mocks.sendSystemEmail).not.toHaveBeenCalled();

    const insert = mocks.tx.queries.find((q) => q.sql.includes('insert into "PasswordResetToken"'))!;
    const tokenId = insert.params[0] as string;
    expect(mocks.cancelled).toEqual(["reset:older-token"]);
    expect(mocks.enqueued).toHaveLength(1);
    const { key, request } = mocks.enqueued[0] as { key: string; request: { purpose: string; recipient: string; expiresAt: Date; subjectTenantId: string | null; rendered: { text: string; templateId: string } } };
    expect(key).toBe(`reset:${tokenId}`);
    expect(request).toMatchObject({ purpose: "AUTH_PASSWORD_RESET", recipient: "ravi@example.test", subjectTenantId: "tenant-1" });
    expect(request.rendered.templateId).toBe("auth.password_reset");
    expect(request.expiresAt.toISOString()).toBe(insert.params[4]);
    // The raw token is in the rendered email only; the database sees its hash.
    const token = /token=([a-f0-9]{64})/.exec(request.rendered.text)![1];
    expect(JSON.stringify(mocks.tx.queries)).not.toContain(token);
    expect(mocks.createAuditLog).toHaveBeenCalledWith(expect.objectContaining({ id: "user-1" }), "PASSWORD_RESET_REQUESTED", "USER", "user-1", null, null, null);
  });

  it("intent: a platform account (no workspace) is served too (D23)", async () => {
    vi.stubEnv("PLATFORM_AUTH_EMAIL_ROUTE", "intent");
    mocks.queryOneAsSystem.mockResolvedValue({ ...USER, tenantId: null, tenantStatus: null });
    await requestPasswordResetByEmail("admin@platform.test");
    expect(mocks.enqueued).toHaveLength(1);
    expect((mocks.enqueued[0].request as { subjectTenantId: string | null }).subjectTenantId).toBeNull();
  });

  it("intent: unknown, inactive and suspended-workspace accounts create nothing", async () => {
    vi.stubEnv("PLATFORM_AUTH_EMAIL_ROUTE", "intent");
    for (const user of [null, { ...USER, status: "INACTIVE" }, { ...USER, tenantStatus: "SUSPENDED" }]) {
      mocks.queryOneAsSystem.mockResolvedValueOnce(user);
      await requestPasswordResetByEmail("someone@example.test");
    }
    expect(mocks.ownTransaction).not.toHaveBeenCalled();
    expect(mocks.sendSystemEmail).not.toHaveBeenCalled();
  });

  it("G-3 intent mode without an SMTP account: the intent is still created (the route decides)", async () => {
    vi.stubEnv("PLATFORM_AUTH_EMAIL_ROUTE", "intent");
    mocks.isSystemEmailConfigured.mockReturnValue(false);
    await requestPasswordResetByEmail("ravi@example.test");
    expect(mocks.ownTransaction).toHaveBeenCalledTimes(1);
    expect(mocks.enqueued).toHaveLength(1);
    expect(mocks.sendSystemEmail).not.toHaveBeenCalled();
  });

  it("G-3 smtp mode (default) without an SMTP account: unchanged, nothing at all", async () => {
    mocks.isSystemEmailConfigured.mockReturnValue(false);
    await requestPasswordResetByEmail("ravi@example.test");
    expect(mocks.queryOneAsSystem).not.toHaveBeenCalled();
    expect(mocks.ownTransaction).not.toHaveBeenCalled();
    expect(mocks.executeAsSystem).not.toHaveBeenCalled();
    expect(mocks.sendSystemEmail).not.toHaveBeenCalled();
  });

  it("intent: an intent failure rolls the whole request back and nothing falls back to SMTP", async () => {
    vi.stubEnv("PLATFORM_AUTH_EMAIL_ROUTE", "intent");
    mocks.ownTransaction.mockRejectedValueOnce(new Error("PLATFORM_INTENT_INVALID"));
    await expect(requestPasswordResetByEmail("ravi@example.test")).rejects.toThrow("PLATFORM_INTENT_INVALID");
    expect(mocks.sendSystemEmail).not.toHaveBeenCalled();
  });
});
