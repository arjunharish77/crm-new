import { beforeEach, describe, expect, it, vi } from "vitest";

const executeMock = vi.hoisted(() => vi.fn());
const rateLimitMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/db/query", () => ({
  query: vi.fn(async () => []),
  queryOne: vi.fn(async () => null),
  execute: executeMock,
  jsonbParam: (value: unknown) => value,
}));
vi.mock("@/lib/db/transaction", () => ({ withTransaction: (_user: unknown, fn: (client: unknown) => unknown) => fn({}) }));
vi.mock("@/lib/server/rate-limit", () => ({ checkRateLimit: rateLimitMock }));
vi.mock("@/lib/repositories/custom-field-values-postgres", () => ({
  customFieldInputOf: () => null,
  customFieldsByRecord: vi.fn(async () => new Map()),
  saveCustomFieldValues: vi.fn(async () => []),
  customFieldFilterColumns: vi.fn(async () => new Map()),
  loadCustomFieldValues: vi.fn(async () => Object.assign(new Map(), { labels: {} })),
}));

import { writeAuditRow } from "@/lib/server/audit-write";

const auditInsert = () => executeMock.mock.calls.find((call) => String(call[0]).includes('insert into "AuditLog"'))!;

describe("writeAuditRow", () => {
  beforeEach(() => {
    executeMock.mockReset().mockResolvedValue(1);
  });

  it("stores the source in metadata", async () => {
    await writeAuditRow(
      { id: "u1", tenantId: "t1", changeSource: { kind: "AUTOMATION", id: "a1", label: "Welcome" } },
      { action: "UPDATE", entityType: "LEAD", entityId: "l1", before: { status: "NEW" }, after: { status: "CONTACTED" }, diff: { status: { before: "NEW", after: "CONTACTED" } } },
    );
    const [sql, values] = auditInsert();
    expect(sql).toContain('"userId"');
    expect(values[1]).toBe("t1");
    expect(values[2]).toBe("u1");
    expect(values[3]).toBe("UPDATE");
    expect(values[9]).toEqual({ source: { kind: "AUTOMATION", id: "a1", label: "Welcome" } });
  });

  it("keeps apiKeyId and merges extra metadata", async () => {
    await writeAuditRow({ id: "u1", tenantId: "t1", apiKeyId: "k1" }, { action: "ASSIGN", entityType: "LEAD", entityId: "l1", extraMetadata: { ruleId: "r1" } });
    expect(auditInsert()[1][9]).toEqual({ apiKeyId: "k1", ruleId: "r1" });
  });

  it("writes null metadata for a plain person", async () => {
    await writeAuditRow({ id: "u1", tenantId: "t1" }, { action: "CREATE", entityType: "NOTE", entityId: "n1", after: { content: "x" } });
    expect(auditInsert()[1][9]).toBeNull();
  });
});

describe("createAuditLog anomaly flag", () => {
  beforeEach(() => {
    executeMock.mockReset().mockResolvedValue(1);
    rateLimitMock.mockReset().mockResolvedValue({ allowed: true });
  });

  it("checks people", async () => {
    const { createAuditLog } = await import("@/lib/repositories/leads-postgres");
    await createAuditLog({ id: "u1", tenantId: "t1" }, "UPDATE", "LEAD", "l1", null, null, null);
    expect(rateLimitMock).toHaveBeenCalledTimes(1);
  });

  it("skips system sources", async () => {
    const { createAuditLog } = await import("@/lib/repositories/leads-postgres");
    await createAuditLog({ id: "u1", tenantId: "t1", changeSource: { kind: "MESSAGE_PROVIDER", channel: "EMAIL" } }, "UPDATE", "ACTIVITY", "a1", null, null, null);
    expect(rateLimitMock).not.toHaveBeenCalled();
    expect(auditInsert()[1][9]).toEqual({ source: { kind: "MESSAGE_PROVIDER", channel: "EMAIL" } });
  });
});
