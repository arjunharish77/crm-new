import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DELETABLE_THINGS, usedBy, usedByLines } from "@/lib/used-by";
import { serverError } from "@/lib/server/http";

describe("the words in a delete window", () => {
  it("counts each kind and names a few", () => {
    expect(usedByLines([
      { kind: "form", count: 2, names: ["Enquiry", "Walk-in"] }, { kind: "view", count: 6, names: ["A", "B", "C", "D"] },
      { kind: "dashboardCard", count: 1, names: [] }, { kind: "role", count: 0, names: [] }, { kind: "person", count: 1200, names: ["Asha"] },
    ])).toEqual(["2 forms: Enquiry, Walk-in", "6 views: A, B, C, D and 2 more", "1 dashboard card", "1,200 people: Asha and 1,199 more"]);
  });
  it("counts what may not be named, and names four at most", () => {
    expect(usedBy(new Map([["view", ["A", null, "B", "C", "D", "E"]]]))).toEqual([{ kind: "view", count: 6, names: ["A", "B", "C", "D"] }]);
  });
});

describe("the settings that can be deleted", () => {
  // Every kind the server can look up is asked for by a screen, with that name.
  const screens = ["access/teams/page", "access/sales-groups/page", "access/roles/templates-panel", "calling/scripts/page", "calling/outcomes/page", "automation/task-playbooks/page",
    "data/activity-types/page", "integrations/use-integrations-settings", "messaging/snippets/page", "integrations/marketplace/page"]
    .map((name) => readFileSync(`src/app/dashboard/settings/${name}.tsx`, "utf8")).join("\n");
  it.each(DELETABLE_THINGS)("%s is looked up before its delete window", (thing) => {
    expect(screens).toContain(`confirmDelete("${thing}", `);
  });
});

describe("a delete the database refuses", () => {
  it.each(["23503", "23001"])("is said in words (%s)", async (code) => {
    const error = Object.assign(new Error('update or delete on table "ActivityType" violates foreign key constraint "Activity_typeId_fkey" on table "Activity"'), { code });
    const response = serverError("Failed to delete activity type", error);
    expect(response.status).toBe(409);
    expect((await response.json()).message).toBe("Other records in the CRM still use this, so it can't be deleted.");
  });
});
