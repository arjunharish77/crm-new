import { describe, expect, it } from "vitest";
import { pickerEntity, recordApiPath } from "@/lib/pick-record";

describe("pick-record helpers", () => {
  it("maps the admin tools' entity types to picker entities", () => {
    expect(pickerEntity("LEAD")).toBe("lead");
    expect(pickerEntity("OPPORTUNITY")).toBe("opportunity");
  });
  it("loads the full picked record by id", () => {
    expect(recordApiPath("LEAD", "l 1")).toBe("/leads/l%201");
    expect(recordApiPath("OPPORTUNITY", "o1")).toBe("/opportunities/o1");
  });
});
