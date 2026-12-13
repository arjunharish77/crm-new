import { beforeEach, describe, expect, it, vi } from "vitest";

const queryMock = vi.fn();
const queryOneMock = vi.fn();
vi.mock("@/lib/db/query", () => ({ query: queryMock, queryOne: queryOneMock, queryAsSystem: queryMock, queryOneAsSystem: queryOneMock, execute: vi.fn(), executeAsSystem: vi.fn() }));
vi.mock("@/lib/server/crm", () => ({ createAuditLog: vi.fn() }));
vi.mock("@/lib/repositories/lead-lists-postgres", () => ({ leadAudienceForList: vi.fn() }));
vi.mock("@/lib/repositories/leads-postgres", () => ({ countLeadAudienceForTenant: vi.fn(), getPendingNbaCountMap: vi.fn(), listLeadAudiencePageForTenant: vi.fn() }));
vi.mock("@/lib/repositories/auth-admin-postgres", () => ({ getCurrentUserById: vi.fn() }));
vi.mock("@/components/views/smart-view-server-query", () => ({ toServerQuery: vi.fn() }));
vi.mock("@/lib/server/communications", async () => ({
  ...(await vi.importActual<any>("@/lib/server/communications")),
  queueCommunicationForTenant: vi.fn(),
}));

describe("campaign lead tokens", () => {
  beforeEach(() => {
    queryMock.mockReset().mockResolvedValue([]);
    queryOneMock.mockReset().mockImplementation(async (sql: string) => {
      if (String(sql).includes("phoneDisplayFormat")) return { country: "IN", displayFormat: "DASHED" };
      if (String(sql).includes('select phone from "User"')) return { phone: "+919000000001" };
      return null;
    });
  });

  it("renders owner phone variants and the lead phone in the workspace format", async () => {
    const { leadTokens } = await import("@/lib/server/marketing-communications");
    const { renderTemplate } = await import("@/lib/server/communications");
    const tokens = await leadTokens("tenant-1", { id: "l1", name: "Asha", phone: "+919876543210", ownerId: "u1" }, {});
    expect(renderTemplate("Call {{owner.phone.national}} or reply to {{phone}}", tokens)).toBe("Call 9000000001 or reply to +91-9876543210");
    expect(tokens.name).toBe("Asha");
  });
});
