import { beforeEach, describe, expect, it, vi } from "vitest";

const auth = vi.hoisted(() => ({ requireInternalUser: vi.fn() }));
const cases = vi.hoisted(() => ({ listCaseCreateOptions: vi.fn() }));
vi.mock("@/lib/server/auth", () => auth);
vi.mock("@/lib/repositories/cases-postgres", () => cases);

import { GET } from "@/app/api/cases/options/route";

describe("GET /api/cases/options (C10)", () => {
  beforeEach(() => {
    auth.requireInternalUser.mockReset().mockResolvedValue({ id: "rep", tenantId: "t1", isTenantAdmin: false });
    cases.listCaseCreateOptions.mockReset().mockResolvedValue({ types: [{ id: "ty", name: "General" }], priorities: [{ id: "pr", name: "Medium", level: 2 }], statuses: [{ id: "st", name: "Open", category: "OPEN", isClosedStatus: false }], queues: [{ id: "qu", name: "Support" }], defaultTypeId: "ty", defaultPriorityId: "pr" });
  });
  it("lets a rep read the case types, priorities, statuses and queues", async () => {
    const response = await GET(new Request("http://localhost/api/cases/options"));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.defaultPriorityId).toBe("pr");
    expect(body.statuses[0].name).toBe("Open");
    expect(body.queues[0].name).toBe("Support");
    expect(auth.requireInternalUser).toHaveBeenCalled();
  });
  it("Service Desk off is 403", async () => {
    cases.listCaseCreateOptions.mockRejectedValue(new Error("MODULE_DISABLED:SERVICE_DESK"));
    expect((await GET(new Request("http://localhost/api/cases/options"))).status).toBe(403);
  });
});
