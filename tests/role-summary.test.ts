import { describe, expect, it } from "vitest";
import { PERMISSION_MODULES, canUseModule } from "@/lib/module-access";
import { describeRecordAccess, describeRoleModules, isAdminRole, summarizeRoleAccess, userCountText } from "@/app/dashboard/settings/access/roles/role-summary";

const texts = (modules: unknown) => describeRoleModules({ modules }).set.map((item) => `${item.label}: ${item.text}`);

describe("role cards", () => {
  it("says each level in plain words, with the module's own name", () => {
    expect(texts({ leads: "write", tasks: "read", reports: "none", views: "full" })).toEqual([
      "Leads: View, create and edit", "Tasks: View only", "Views: Full access", "Reports: No access",
    ]);
    expect(texts({ voiceBots: "write" })).toEqual(["Voice bots: Use"]);
    expect((["none", "read", "write", "full"] as const).map((level) => texts({ internalTickets: level })[0])).toEqual([
      "Internal Tickets: No access", "Internal Tickets: Answer only", "Internal Tickets: Raise", "Internal Tickets: Raise and assign",
    ]);
  });

  it("reads detailed permissions instead of printing [object Object]", () => {
    expect(texts({ applications: { read: true, create: true, update: true, manage: false } })).toEqual(["Applications: View, create and edit"]);
    expect(texts({ applications: {} })).toEqual(["Applications: No access"]);
    expect(texts({ applications: { read: true, bulkReview: true } })).toEqual(["Applications: View and bulk review"]);
  });

  it("matches the server for Applications, where a plain level below Full opens nothing", () => {
    expect(texts({ applications: "read" })).toEqual(["Applications: No access"]);
    expect(texts({ applications: "full" })).toEqual(["Applications: Full access"]);
  });

  it("lists the modules a role leaves alone, and copes with missing permissions", () => {
    const { set, notLimited } = describeRoleModules({ modules: { leads: "none" } });
    expect(set).toHaveLength(1);
    expect(notLimited).toContain("Opportunities");
    expect(notLimited).not.toContain("Leads");
    // A role that never set Internal Tickets isn't limited: it counts as raise and assign.
    expect(notLimited).toContain("Internal Tickets");
    expect(canUseModule({ role: { permissions: { modules: { leads: "none" } } } } as any, "internalTickets", "full")).toBe(true);
    expect(describeRoleModules(null).set).toEqual([]);
    expect(describeRoleModules({ modules: { leads: null } }).set).toEqual([]);
  });

  it("describes record access as the server applies it", () => {
    expect(describeRecordAccess({ recordAccess: "OWN" })).toBe("Own records");
    expect(describeRecordAccess({ recordAccess: "TEAM" })).toBe("Own and team records");
    expect(describeRecordAccess({})).toBe("All records");
    expect(describeRecordAccess({ recordAccess: "ALL", isPartnerRole: true })).toBe("Own records");
  });

  it("sums a role up in one line for the roles table", () => {
    expect(summarizeRoleAccess(null)).toBe("Nothing limited");
    expect(summarizeRoleAccess({ modules: { leads: "full", opportunities: "write", tasks: "read", reports: "none", applications: { read: true } } })).toBe(`1 full · 1 edit · 1 view only · 1 custom · 1 no access · ${PERMISSION_MODULES.filter((module) => !module.whenUnset).length - 4} not limited`);
    const everything = (level: string) => ({ modules: Object.fromEntries(PERMISSION_MODULES.map((module) => [module.key, level])) });
    expect(summarizeRoleAccess(everything("full"))).toBe("Full access to everything");
    expect(summarizeRoleAccess(everything("none"))).toBe("No access to any module");
    // Portals is shut until a role names it, so a role that is Full on all the others doesn't have everything.
    const { portals: _portals, ...others } = everything("full").modules as Record<string, string>;
    expect(summarizeRoleAccess({ modules: others })).toBe(`${PERMISSION_MODULES.length - 1} full`);
    expect(describeRoleModules({ modules: others }).closed).toEqual(["Portals"]);
  });

  it("marks the role that makes its people admins", () => {
    expect(isAdminRole({ modules: { admin: "full" } })).toBe(true);
    expect(isAdminRole({ modules: { admin: "write" } })).toBe(false);
    expect(isAdminRole(null)).toBe(false);
  });

  it("counts users", () => {
    expect([userCountText(undefined), userCountText(1), userCountText(12)]).toEqual(["No users", "1 user", "12 users"]);
  });
});
