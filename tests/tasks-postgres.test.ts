import { beforeEach, describe, expect, it, vi } from "vitest";

const queryMock = vi.fn();
const queryOneMock = vi.fn();
const executeMock = vi.fn();
const createUserNotificationMock = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("@/lib/server/notifications", () => ({ createUserNotification: createUserNotificationMock }));

vi.mock("@/lib/db/query", () => ({
  query: queryMock,
  queryOne: queryOneMock,
  execute: executeMock,
  queryAsSystem: queryMock,
  queryOneAsSystem: queryOneMock,
  executeAsSystem: executeMock,
}));

vi.mock("@/lib/db/transaction", () => ({
  withTransaction: vi.fn(async (_ctx, fn) => fn({ query: vi.fn() })),
}));

describe("direct Postgres tasks repository", () => {
  beforeEach(() => {
    queryMock.mockReset();
    queryOneMock.mockReset();
    executeMock.mockReset();
  });

  it("lists tasks with tenant and owner scope", async () => {
    queryMock
      .mockResolvedValueOnce([{ id: "task-1", ownerId: "user-1", createdBy: "user-1" }])
      .mockResolvedValueOnce([{ id: "user-1", name: "User One" }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);

    const { listTasksForTenant } = await import("@/lib/repositories/tasks-postgres");
    const result = await listTasksForTenant(
      { id: "user-1", tenantId: "tenant-1", role: { permissions: { recordAccess: "OWN" } } },
      { due: "upcoming" },
    );

    expect(result).toHaveLength(1);
    expect(queryMock.mock.calls[0][0]).toContain('"tenantId" = $1');
    expect(queryMock.mock.calls[0][0]).toContain('"ownerId" = $2');
    expect(queryMock.mock.calls[0][0]).toContain('"dueAt" >= $3');
  });

  it("reads a typed due date day first, and refuses one it can't read", async () => {
    queryOneMock.mockResolvedValue(null);
    const { createTaskForTenant } = await import("@/lib/repositories/tasks-postgres");
    const user = { id: "user-1", tenantId: "tenant-1" } as never;
    await createTaskForTenant(user, { title: "Call", dueAt: "05/01/2027", reminderAt: "2027-01-04T04:30:00.000Z" }).catch(() => undefined);
    const insert = queryOneMock.mock.calls.find(([sql]) => String(sql).includes('insert into "Task"'))!;
    expect([insert[1][11], insert[1][12]]).toEqual(["2027-01-05", "2027-01-04T04:30:00.000Z"]);
    await expect(createTaskForTenant(user, { title: "Call", dueAt: "31/02/2027" })).rejects.toThrow("Write dates as 2027-01-05 or 05/01/2027.");
  });

  it("processes due reminders and clears reminderAt", async () => {
    queryMock.mockResolvedValueOnce([{ id: "task-1" }, { id: "task-2" }, { id: "task-3" }]);
    // Another run took task-3 first: its claim gives no row, so it isn't sent twice.
    queryOneMock.mockImplementation(async (sql: string, params: unknown[]) =>
      String(sql).includes('"reminderAt" = null') && params[2] !== "task-3" ? { id: params[2] } : null,
    );

    const { processDueTaskReminders } = await import("@/lib/repositories/tasks-postgres");
    const result = await processDueTaskReminders(new Date("2026-07-18T00:00:00.000Z"));

    expect(result).toEqual({ processed: [{ taskId: "task-1" }, { taskId: "task-2" }] });
  });

  it("writes the reminder's due time in the workspace time zone, not the server's", async () => {
    queryMock.mockResolvedValueOnce([{ id: "task-1", tenantId: "tenant-1", ownerId: "user-1", title: "Call parent", dueAt: "2026-07-18T09:30:00.000Z", metadata: {} }]);
    queryOneMock.mockImplementation(async (sql: string) =>
      String(sql).includes('"TenantConfig"') ? { featureFlags: { generalSettings: { timezone: "Asia/Kolkata" } } }
        : String(sql).includes('"reminderAt" = null') ? { id: "task-1" } : null,
    );
    const { processDueTaskReminders } = await import("@/lib/repositories/tasks-postgres");
    await processDueTaskReminders(new Date("2026-07-18T09:00:00.000Z"));
    expect(createUserNotificationMock).toHaveBeenCalledWith(expect.objectContaining({
      message: 'Reminder: "Call parent" is due 18/07/2026, 03:00 PM.',
    }));
  });
});
