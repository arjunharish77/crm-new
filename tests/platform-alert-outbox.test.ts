import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn(), queryAsSystem: vi.fn(), clientQuery: vi.fn(), notify: vi.fn(), withClient: vi.fn() }));
vi.mock("@/lib/db/query", () => ({ query: mocks.query, queryOne: mocks.queryOne, queryAsSystem: mocks.queryAsSystem }));
vi.mock("@/lib/db/transaction", () => ({ withTransaction: (_context: unknown, fn: (tx: unknown) => unknown) => fn({ query: mocks.clientQuery }) }));
vi.mock("@/lib/db/pool", () => ({ withClient: mocks.withClient }));
vi.mock("@/lib/server/notifications", () => ({ createPlatformAdminNotification: mocks.notify }));
import { enqueuePlatformAlert, processPlatformAlerts } from "@/lib/server/platform-alert-outbox";
import { PLATFORM_ALERT_EVENT } from "@/lib/server/platform-alert-contract";
const id = randomUUID();
const payload = { kind: "USAGE_LIMIT" as const, source: { metric: "ACTIVE_USERS" as const, period: "current", level: 80 as const, occurrenceId: id }, title: "Seat warning", message: "Check usage.", data: { event: "USAGE_LIMIT_WARNING" as const, metric: "ACTIVE_USERS" as const, level: 80 as const, limit: 10 } };
const claim = () => ({ id, tenantId: "tenant-a", status: "PROCESSING", retryCount: 1, payload, payloadHash: "hash" });
beforeEach(() => {
  vi.clearAllMocks(); vi.stubEnv("ENFORCE_TENANT_RLS", "true");
  mocks.queryAsSystem.mockResolvedValue([{ id, tenantId: "tenant-a" }]);
  mocks.query.mockResolvedValue([{ userId: "platform-a" }]);
  mocks.queryOne.mockImplementation(async (sql: string) => {
    if (sql.includes("as \"tenantId\"")) return { tenantId: "tenant-a" };
    if (sql.startsWith("with due")) return claim();
    if (sql.startsWith("select case")) return { payload };
    if (sql.includes('from "Notification"')) return { userId: "platform-a", tenantId: null };
    return { id };
  });
  mocks.clientQuery.mockResolvedValue({ command: "COMMIT", rows: [], rowCount: 1 });
  mocks.withClient.mockImplementation(async (fn: (client: unknown) => unknown) => fn({ query: mocks.clientQuery }));
});
afterEach(() => vi.unstubAllEnvs());
describe("platform-alert worker boundary", () => {
  it("delivers and acknowledges with one owner client and deterministic IDs", async () => {
    expect(await processPlatformAlerts()).toMatchObject({ processed: 1, failed: 0 });
    const firstId = mocks.notify.mock.calls[0][2];
    expect(firstId).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-5[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
    expect(mocks.notify.mock.calls[0][1]).toHaveProperty("query", mocks.clientQuery);
    expect(mocks.notify.mock.calls[0][0].data.tenantId).toBe("tenant-a");
    await processPlatformAlerts();
    expect(mocks.notify.mock.calls[1][2]).toBe(firstId);
    expect(mocks.clientQuery.mock.calls.some(([sql]) => String(sql).includes("status='PROCESSED'"))).toBe(true);
  });
  it("refuses a stale claim before notification insertion", async () => {
    mocks.queryOne.mockImplementation(async (sql: string) => sql.startsWith("with due") ? claim() : null);
    expect(await processPlatformAlerts()).toMatchObject({ stale: 1 });
    expect(mocks.notify).not.toHaveBeenCalled();
    const read = mocks.queryOne.mock.calls.find(([sql]) => String(sql).startsWith("select case"))!;
    expect(read[1]).toEqual(expect.arrayContaining([id, "tenant-a", PLATFORM_ALERT_EVENT, 1, 1, "hash"]));
    expect(mocks.clientQuery).toHaveBeenCalledWith("rollback");
  });
  it("permanently rejects malformed payload without reading recipients", async () => {
    mocks.queryOne.mockResolvedValueOnce({ ...claim(), payload: { ...payload, tenantId: "foreign" } }).mockResolvedValueOnce({ id });
    expect(await processPlatformAlerts()).toMatchObject({ failed: 1 });
    expect(mocks.withClient).not.toHaveBeenCalled();
    expect(mocks.queryOne.mock.calls[1][1]).toContain("INVALID_PLATFORM_ALERT");
  });
  it("rejects an occurrence/event identity mismatch", async () => {
    mocks.queryOne.mockResolvedValueOnce({ ...claim(), id: randomUUID() }).mockResolvedValueOnce({ id });
    expect(await processPlatformAlerts()).toMatchObject({ failed: 1 });
    expect(mocks.notify).not.toHaveBeenCalled();
  });
  it("rolls back failed acknowledgement, persists only a redacted retry", async () => {
    mocks.clientQuery.mockImplementation(async (sql: string) => {
      if (sql.includes("status='PROCESSED'")) throw new Error("secret-payload-must-not-escape");
      return { command: "COMMIT", rows: [], rowCount: 1 };
    });
    expect(await processPlatformAlerts()).toMatchObject({ retried: 1 });
    expect(mocks.clientQuery).toHaveBeenCalledWith("rollback");
    const retry = mocks.queryOne.mock.calls.find(([sql]) => String(sql).startsWith('update "DomainEventOutbox"'))!;
    expect(retry[1]).toContain("PLATFORM_ALERT_DELIVERY_FAILED");
    expect(JSON.stringify(retry[1])).not.toContain("secret-payload");
  });
  it("never requeues a generation already processed by another worker", async () => {
    mocks.notify.mockRejectedValueOnce(new Error("DB disconnect after prior processing"));
    const before = mocks.queryOne.getMockImplementation()!;
    mocks.queryOne.mockImplementation((sql: string, ...rest: unknown[]) => sql.startsWith('update "DomainEventOutbox"') ? null : before(sql, ...rest));
    expect(await processPlatformAlerts()).toMatchObject({ stale: 1, retried: 0 });
  });
  it("rolls back if acknowledgement silently updates no claimed event", async () => {
    mocks.clientQuery.mockImplementation(async (sql: string) => ({ command: "COMMIT", rows: [], rowCount: sql.includes("status='PROCESSED'") ? 0 : 1 }));
    expect(await processPlatformAlerts()).toMatchObject({ retried: 1 });
    expect(mocks.clientQuery).toHaveBeenCalledWith("rollback");
  });
  it("never acknowledges or overwrites a notification ID owned by a foreign tenant", async () => {
    const prior = mocks.queryOne.getMockImplementation()!;
    mocks.queryOne.mockImplementation((sql: string, ...rest: unknown[]) => sql.includes('from "Notification"') ? { userId: "foreign", tenantId: "b" } : prior(sql, ...rest));
    expect(await processPlatformAlerts()).toMatchObject({ retried: 1, processed: 0 });
    expect(mocks.clientQuery).toHaveBeenCalledWith("rollback");
  });
  it("records a no-recipient outcome rather than routing to a tenant user", async () => {
    mocks.query.mockResolvedValue([]);
    expect(await processPlatformAlerts()).toMatchObject({ processed: 1 });
    expect(mocks.notify).not.toHaveBeenCalled();
    expect(mocks.clientQuery.mock.calls.find(([sql]) => String(sql).includes("status='PROCESSED'"))![1]).toContain("NO_ELIGIBLE_PLATFORM_RECIPIENTS");
  });
  it("leaves exhausted claims failed and never opens the bridge", async () => {
    mocks.queryOne.mockResolvedValueOnce({ ...claim(), retryCount: 5, status: "FAILED" });
    expect(await processPlatformAlerts()).toMatchObject({ failed: 1 });
    expect(mocks.withClient).not.toHaveBeenCalled();
  });
  it("does not expose a tenant/event ID execution API or accept oversized batches", async () => {
    await expect(processPlatformAlerts(26)).rejects.toThrow("PLATFORM_ALERT_BATCH_INVALID");
    expect(mocks.queryAsSystem).not.toHaveBeenCalled();
  });
  it("does not expose database error text on failed discovery", async () => {
    mocks.queryAsSystem.mockRejectedValueOnce(new Error("credential-secret"));
    await expect(processPlatformAlerts()).rejects.toThrow(/^PLATFORM_ALERT_DISCOVERY_FAILED$/);
  });
  it("enqueues only on the caller client and refuses foreign SQL scope", async () => {
    const client = { query: vi.fn() };
    await enqueuePlatformAlert("tenant-a", payload, client);
    expect(mocks.query.mock.calls[0][2]).toBe(client);
    mocks.queryOne.mockResolvedValueOnce({ tenantId: "foreign" });
    await expect(enqueuePlatformAlert("tenant-a", payload, client)).rejects.toThrow("FORBIDDEN");
  });
});
