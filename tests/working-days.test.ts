import { describe, expect, it } from "vitest";
import { workingDayNumbers } from "@/lib/working-days";
import { createResponseClock, parseWorkingHours } from "@/lib/server/reports/first-response";

describe("working days", () => {
  it.each([[[1, 2, 6], [1, 2, 6]], [["MON", "Tuesday", "sat"], [1, 2, 6]], [["1", "0"], [1, 0]], [["MON", 1, "holiday", 9, null], [1]], [undefined, []]])("%j", (days, expected) => {
    expect(workingDayNumbers(days)).toEqual(expected);
  });

  it("a team saved with day names is measured on those days, not on none", () => {
    const hours = parseWorkingHours({ days: ["MON", "TUE", "WED", "THU", "FRI", "SAT"], start: "09:30", end: "18:30" }, "Asia/Kolkata");
    // Wednesday 23 Dec 2026, 10:00 to 11:30 in India; then over a Sunday.
    expect(createResponseClock()("2026-12-23T04:30:00Z", "2026-12-23T06:00:00Z", hours)).toBe(90);
    expect(createResponseClock()("2026-12-26T12:30:00Z", "2026-12-28T04:30:00Z", hours)).toBe(60);
  });
});
