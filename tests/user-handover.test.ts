import { describe, expect, it } from "vitest";
import { describeHandover, isHandoverKind } from "@/lib/user-handover";

describe("handing over records", () => {
  it("says what is handed over, in words, without the empty kinds", () => {
    expect(describeHandover({ leads: 1200, opportunities: 0, tasks: 1, cases: 2 })).toBe("1,200 leads, 1 open task, 2 open cases");
    expect(describeHandover({ leads: 1 })).toBe("1 lead");
    expect(describeHandover({ applications: 1, tickets: 3 })).toBe("1 open application, 3 open internal tickets");
    expect(describeHandover({})).toBe("");
  });

  it("knows its kinds", () => {
    expect(isHandoverKind("tasks")).toBe(true);
    expect(isHandoverKind("tickets")).toBe(true);
    expect(isHandoverKind("users")).toBe(false);
  });
});
