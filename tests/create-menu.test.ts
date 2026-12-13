import { describe, expect, it } from "vitest";
import { createMenuItems, taskCreateHref } from "@/lib/create-menu";

const all = () => true;

describe("header Create menu (C1)", () => {
  it("offers case and application when their modules and permissions allow", () => {
    expect(createMenuItems({ canWrite: all, opportunityEnabled: true, serviceDeskEnabled: true, applicationsAllowed: true })).toEqual(["lead", "opportunity", "task", "activity", "case", "application"]);
  });
  it("hides what the user or workspace can't create", () => {
    expect(createMenuItems({ canWrite: (module) => module !== "opportunities", opportunityEnabled: true, serviceDeskEnabled: false, applicationsAllowed: false })).toEqual(["lead", "task", "activity"]);
    expect(createMenuItems({ canWrite: all, opportunityEnabled: false, serviceDeskEnabled: true, applicationsAllowed: false })).toEqual(["lead", "task", "activity", "case"]);
  });
  it("a task started on an opportunity carries the opportunity and its lead", () => {
    expect(taskCreateHref({ opportunityId: "o1", leadId: "l1" })).toBe("/dashboard/tasks?create=1&leadId=l1&opportunityId=o1");
    expect(taskCreateHref({})).toBe("/dashboard/tasks?create=1");
  });
});
