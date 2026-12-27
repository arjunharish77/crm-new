import { describe, expect, it } from "vitest";
import { describeLeadListUsage, leadListInUseMessage, leadListRights } from "@/lib/lead-lists";

const user = (id: string, level: string, extra = {}) => ({ id, role: { permissions: { modules: { leads: level } } }, ...extra }) as any;

describe("who may change a list", () => {
  const list = { createdBy: "maker" };
  it("lets its maker rename and delete it, as far as their role goes", () => {
    expect(leadListRights(user("maker", "full"), list)).toEqual({ rename: true, remove: true });
    expect(leadListRights(user("maker", "write"), list)).toEqual({ rename: true, remove: false });
    expect(leadListRights(user("maker", "read"), list)).toEqual({ rename: false, remove: false });
  });
  it("lets an admin, and nobody else", () => {
    expect(leadListRights(user("other", "full", { isTenantAdmin: true }), list)).toEqual({ rename: true, remove: true });
    expect(leadListRights(user("other", "full"), list)).toEqual({ rename: false, remove: false });
    expect(leadListRights(user("other", "full"), { createdBy: null })).toEqual({ rename: false, remove: false });
    expect(leadListRights(null, list)).toEqual({ rename: false, remove: false });
    expect(leadListRights(user("maker", "full"), null)).toEqual({ rename: false, remove: false });
  });
});

describe("what uses a list", () => {
  it("is nothing when nothing does", () => {
    expect(describeLeadListUsage([])).toBeNull();
    expect(describeLeadListUsage([{ kind: "journey", count: 0, names: [] }])).toBeNull();
  });
  it("counts each kind, with names where the person may see them", () => {
    expect(describeLeadListUsage([{ kind: "campaign", count: 1, names: [] }])).toBe("1 campaign");
    expect(describeLeadListUsage([{ kind: "campaign", count: 4, names: ["A", "B", "C"] }, { kind: "journey", count: 2, names: [] }, { kind: "automation", count: 1, names: ["D"] }]))
      .toBe("4 campaigns (A, B, C and 1 more), 2 journeys and 1 automation (D)");
  });
  it("says what to do next", () => {
    expect(leadListInUseMessage([{ kind: "callCampaign", count: 2, names: [] }])).toBe("This list can't be deleted. It's used by 2 call campaigns. Choose another list there first.");
  });
});
