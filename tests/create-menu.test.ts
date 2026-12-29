import { describe, expect, it } from "vitest";
import { createMenuItems } from "@/lib/create-menu";

const all = () => true;

describe("header Create menu (C1)", () => {
  it("offers case, internal ticket and application when their modules and permissions allow", () => {
    expect(createMenuItems({ canWrite: all, opportunityEnabled: true, serviceDeskEnabled: true, ticketsAllowed: true, applicationsAllowed: true })).toEqual(["lead", "opportunity", "task", "activity", "case", "ticket", "application"]);
  });
  it("hides what the user or workspace can't create", () => {
    expect(createMenuItems({ canWrite: (module) => module !== "opportunities", opportunityEnabled: true, serviceDeskEnabled: false, ticketsAllowed: false, applicationsAllowed: false })).toEqual(["lead", "task", "activity"]);
    expect(createMenuItems({ canWrite: all, opportunityEnabled: false, serviceDeskEnabled: true, ticketsAllowed: false, applicationsAllowed: false })).toEqual(["lead", "task", "activity", "case"]);
  });
});
