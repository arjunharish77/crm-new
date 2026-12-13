import { describe, expect, it } from "vitest";
import { popupOutcomeLead } from "@/lib/telephony-call-status";

describe("incoming-call popup: whose call is it (C3)", () => {
  it("uses the chosen lead, else the only match, else nobody yet", () => {
    expect(popupOutcomeLead([{ id: "a" }, { id: "b" }], "b")).toBe("b");
    expect(popupOutcomeLead([{ id: "a" }])).toBe("a");
    expect(popupOutcomeLead([{ id: "a" }, { id: "b" }])).toBeNull();
    expect(popupOutcomeLead([])).toBeNull();
  });
});
