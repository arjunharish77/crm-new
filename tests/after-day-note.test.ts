import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db/query", () => ({ queryOne: vi.fn() }));

import { afterDayNote } from "@/lib/after-day-note";
import { isBeforeOrAfter } from "@/lib/server/date-format";

describe("the note beside \"after\" a day", () => {
  it("says what the check does", () => {
    const after = (field: string, value = "2027-01-01") => ({ field, operator: "after", value });
    expect(afterDayNote(after("createdAt"), "date")).toBe("That day itself is included.");
    expect(isBeforeOrAfter("2027-01-01T05:00:00.000Z", "after", "2027-01-01", "Asia/Kolkata")).toBe(true);
    expect(afterDayNote(after("opportunity.expectedCloseDate"), "DATE")).toBe("Starts the day after.");
    expect(isBeforeOrAfter("2027-01-01T00:00:00.000Z", "after", "2027-01-01", "Asia/Kolkata")).toBe(false);
    expect(afterDayNote(after("lead.customFields.metAt"), "DATE")).toBe("Starts the day after.");
    expect(afterDayNote(after("lead.customFields.visit"), "DATETIME")).toBe("That day itself is included.");
  });
  it("is silent for anything else", () => {
    expect(afterDayNote({ field: "createdAt", operator: "before", value: "2027-01-01" }, "date")).toBeNull();
    expect(afterDayNote({ field: "createdAt", operator: "after", value: "2027-01-01 10:00" }, "date")).toBeNull();
    expect(afterDayNote({ field: "title", operator: "after", value: "2027-01-01" })).toBeNull();
  });
});
