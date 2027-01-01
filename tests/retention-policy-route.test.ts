import { beforeEach, describe, expect, it, vi } from "vitest";

// ENT-05 (owner, 1 Jan 2027): nobody can set the audit log's period under 365 days, and the answer says why.
const mocks = vi.hoisted(() => ({ requirePlatformAdmin: vi.fn(), query: vi.fn(), queryOne: vi.fn(), execute: vi.fn(), audit: vi.fn() }));
vi.mock("@/lib/server/auth", () => ({ requirePlatformAdmin: mocks.requirePlatformAdmin }));
vi.mock("@/lib/db/query", () => ({ query: mocks.query, queryOne: mocks.queryOne, execute: mocks.execute, queryAsSystem: mocks.query, queryOneAsSystem: mocks.queryOne, executeAsSystem: mocks.execute }));
vi.mock("@/lib/server/platform-audit", () => ({
  withPlatformAdminTransaction: (_actor: unknown, _scope: unknown, work: (tx: unknown) => unknown) => work({ query: async () => ({ rowCount: 1 }) }),
  writePlatformAuditRow: mocks.audit,
  recordPlatformAuditBestEffort: vi.fn(),
}));

const patch = async (body: unknown) => {
  const { PATCH } = await import("@/app/api/platform-admin/retention/policy/[tenantId]/route");
  return PATCH(new Request("http://localhost/api/platform-admin/retention/policy/t-1", { method: "PATCH", body: JSON.stringify(body) }), { params: Promise.resolve({ tenantId: "t-1" }) });
};
const updates = () => mocks.queryOne.mock.calls.filter(([sql]) => String(sql).startsWith("update"));

describe("PATCH /api/platform-admin/retention/policy/[tenantId]", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requirePlatformAdmin.mockResolvedValue({ id: "admin-1", isPlatformAdmin: true });
    mocks.queryOne.mockResolvedValue({ id: "policy-1", tenantId: "t-1", auditLogRetentionDays: 400 });
  });

  it("refuses an audit log period under 365 days, in words the screen shows as they are", async () => {
    const response = await patch({ leadRetentionDays: 700, auditLogRetentionDays: 364 });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ code: "USER_MESSAGE", message: "Keep the audit log for at least 365 days." });
    expect(updates()).toHaveLength(0);
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it("saves 365 days, and off", async () => {
    expect((await patch({ auditLogRetentionDays: 365 })).status).toBe(200);
    expect((await patch({ auditLogRetentionDays: null })).status).toBe(200);
    expect(updates().map(([, values]) => values[1])).toEqual([365, null]);
  });
});
